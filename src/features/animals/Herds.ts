import * as THREE from 'three';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { GameContext } from '../../game/contracts';
import type { Handoff } from '../../game/registry';
import { CONFIG } from '../../config';
import { Rng } from '../../core/rng';
import { reportError } from '../../core/debugOverlay';
import { warmMaterials } from '../../core/warm';
import { setUpdateRange } from '../../core/nogc';
import { len2, len3 } from '../../core/math';
import { ANIMALS, herdBudget } from './config';
import { CLIP, CLIP_DUR, QN, RIGS, bakeAnimals, clipRows, type BakedAnimals, type Rig } from './clips';
import { animalGeometry, animalLodGeometry, chickenGeometry } from './model';
import { LIVE_WIDTH, makeAnimalMaterial, makeBlobMaterial, syncAnimalUniforms } from './material';
import { QuadRags, ragRigOf, type CarBox, type QBody } from './QuadRag';
import { DEFAULT_FAUNA, SPECIES, SPECIES_IDS, pickLook, type SpeciesDef } from './species';
import type { HerdInfo, HerdSpawn, HerdSpecies } from './types';
import type { AnimalVoices } from './voices';

/**
 * C05 · herds. Every animal is a row of typed arrays (cap 640); herds are small objects owning member lists, an area
 * (pen rectangle or pasture circle, LOCAL), a 9×9 ground grid and a stampede state. Boids tick at 10 Hz (30 Hz near
 * the camera, 6 Hz on low quality): separation, alignment, cohesion, wander targets inside the area, graze stops.
 * Scares (fast vehicles, horns, blasts, a hero landing, a low plane) start STAMPEDES: the herd gallops away together,
 * breaks the farm fences and bowls people over. Hits (the player's car, blasts, the hero) launch animals as verlet
 * quad ragdolls (QuadRag.ts, live rows drawn by our skinning shader) or, beyond the row budget / chickens, as rigid
 * tumbling bodies. They lie a while, get up and wander off dazed.
 * Rendering: one InstancedMesh per species present (+ a box LOD beyond lodDistance) + one blob-shadow draw.
 * Floating origin: everything LOCAL, `shift()` on originShift; meshes are noOriginShift (matrices rewritten each frame).
 */

export const AST = { idle: 0, graze: 1, walk: 2, alert: 3, flee: 4, lie: 5, rag: 6, getUp: 7, tumble: 8, rear: 9 } as const;
const CAP = 640;
const GRID = 9;
const TAU = Math.PI * 2;

export class Herd {
  id = 0;
  species: HerdSpecies = 'cow';
  spIdx = 0;
  sp: SpeciesDef = SPECIES.cow;
  rig: Rig | null = null;
  readonly members: number[] = [];
  count0 = 0;
  /** Area (LOCAL): pen rectangle (hx, hz, yaw) or pasture circle (r). */
  cx = 0;
  cz = 0;
  r = 20;
  rect = false;
  hx = 0;
  hz = 0;
  yaw = 0;
  cs = 1;
  sn = 0;
  stampT = 0;
  sdx = 0;
  sdz = 1;
  owner = '';
  wild: string | null = null;
  coop: THREE.Vector3 | null = null;
  coopBurst = false;
  seed = 1;
  acc = 0;
  driftT = 30;
  voiceT = 3;
  /** Centroid, average velocity, bbox (LOCAL, refreshed each tick). */
  mx = 0;
  mz = 0;
  avx = 0;
  avz = 0;
  minX = 0;
  maxX = 0;
  minZ = 0;
  maxZ = 0;
  readonly grid = new Float32Array(GRID * GRID);
  /** Grid size in use: 9 near the camera, 5 far away (terrain samples are costly beyond the collider ring). */
  gn = GRID;
  gx0 = 0;
  gz0 = 0;
  gstep = 1;
  gridOk = false;
  /** Migration column (ABSOLUTE x,z pairs) + progress index. */
  path: Float64Array | null = null;
  pathI = 0;
  calm = true;
  /** Seconds since the last scare (calming down). */
  quiet = 99;
  /** spawnLoose: a herd of 1 still in the air; its area moves to wherever the animal comes down. */
  loose = false;
  dustT = 0;
}

interface Draw {
  mesh: THREE.InstancedMesh;
  iA: THREE.InstancedBufferAttribute;
  iB: THREE.InstancedBufferAttribute;
  iL: THREE.InstancedBufferAttribute;
  n: number;
  cap: number;
}

interface SpRender {
  full: Draw;
  lod: Draw | null;
  mat: THREE.MeshStandardMaterial;
  geos: THREE.BufferGeometry[];
}

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _v = new THREE.Vector3();
const _w = new THREE.Vector3();
const _ev = new THREE.Vector3();
const _hit = new THREE.Vector3();
const _frustum = new THREE.Frustum();
const _sphere = new THREE.Sphere();
const _pv = new THREE.Matrix4();
const _rows = new Float32Array(3);
const _hand: Handoff = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), yaw: 0, pitch: 0, agl: 0, grounded: true };
const _car: CarBox = { on: false, c: new THREE.Vector3(), q: new THREE.Quaternion(), qi: new THREE.Quaternion(), h: new THREE.Vector3(), v: new THREE.Vector3() };
const _sweepP = Array.from({ length: 6 }, () => new THREE.Vector3());
const _sweepQi = Array.from({ length: 6 }, () => new THREE.Quaternion());
const _tq = new THREE.Quaternion();

const rr = (a: number, b: number) => a + Math.random() * (b - a);
const packHex = (hex: number) => ((hex >> 16) & 255) * 65536 + ((hex >> 8) & 255) * 256 + (hex & 255);

export class Herds {
  readonly herds: Herd[] = [];
  private nextId = 1;
  // ── animals (SoA) ──
  readonly used = new Uint8Array(CAP);
  readonly spc = new Uint8Array(CAP);
  readonly rsI = new Int8Array(CAP);
  readonly hd = new Int32Array(CAP).fill(-1);
  readonly st = new Uint8Array(CAP);
  readonly stT = new Float32Array(CAP);
  readonly x = new Float64Array(CAP);
  readonly y = new Float64Array(CAP);
  readonly z = new Float64Array(CAP);
  readonly vx = new Float32Array(CAP);
  readonly vy = new Float32Array(CAP);
  readonly vz = new Float32Array(CAP);
  readonly yaw = new Float32Array(CAP);
  readonly spd = new Float32Array(CAP);
  readonly dvx = new Float32Array(CAP);
  readonly dvz = new Float32Array(CAP);
  readonly tx = new Float32Array(CAP);
  readonly tz = new Float32Array(CAP);
  readonly clip = new Uint8Array(CAP);
  readonly clipT = new Float32Array(CAP);
  readonly ph = new Float32Array(CAP);
  readonly pclip = new Uint8Array(CAP);
  readonly pclipT = new Float32Array(CAP);
  readonly fade = new Float32Array(CAP);
  readonly seed = new Float32Array(CAP);
  readonly scl = new Float32Array(CAP);
  readonly hideP = new Float32Array(CAP);
  readonly patchP = new Float32Array(CAP);
  readonly flags = new Float32Array(CAP);
  readonly soot = new Uint8Array(CAP);
  readonly rag = new Int16Array(CAP).fill(-1);
  /** Live row an animal blends out of after a ragdoll (get-up), −1 none. */
  readonly liveB = new Int16Array(CAP).fill(-1);
  readonly daze = new Float32Array(CAP);
  readonly gsx = new Float32Array(CAP);
  readonly gsz = new Float32Array(CAP);
  readonly hitCd = new Float32Array(CAP);
  readonly rearT = new Float32Array(CAP);
  /** Rigid tumble orientation + spin (chickens, bodies beyond the ragdoll rows). */
  readonly qx = new Float32Array(CAP);
  readonly qy = new Float32Array(CAP);
  readonly qz = new Float32Array(CAP);
  readonly qw = new Float32Array(CAP);
  readonly wx = new Float32Array(CAP);
  readonly wy = new Float32Array(CAP);
  readonly wz = new Float32Array(CAP);
  readonly peck = new Float32Array(CAP);
  readonly flap = new Float32Array(CAP);
  private readonly freeList: number[] = [];
  // T2 hook (T2-N13-b): petrify. stone[i] = 1 holds an animal exactly as it is (no step: pose, clip frame, mid-air
  // tumble kept) with hide + patch = the stone colour; any launch (a hit, a blast) breaks the stone first.
  readonly stone = new Uint8Array(CAP);
  private readonly stoneCol = new Float32Array(CAP * 2);
  petrify(c: THREE.Vector3, r: number, hex: number): number {
    let n = 0;
    for (let i = 0; i < CAP; i++) {
      if (!this.used[i] || this.stone[i] || this.st[i] === AST.rag || len3(this.x[i] - c.x, this.y[i] - c.y, this.z[i] - c.z) > r) continue;
      this.stone[i] = 1;
      this.stoneCol[i * 2] = this.hideP[i];
      this.stoneCol[i * 2 + 1] = this.patchP[i];
      this.hideP[i] = this.patchP[i] = packHex(hex);
      n++;
    }
    return n;
  }
  unpetrify(c: THREE.Vector3, r: number, shatter: number): number {
    let n = 0;
    for (let i = 0; i < CAP; i++) {
      if (!this.stone[i] || len3(this.x[i] - c.x, this.y[i] - c.y, this.z[i] - c.z) > r) continue;
      this.unstone(i);
      if (shatter > 0) this.launch(i, (this.x[i] - c.x) * 0.3 + rr(-2, 2) * shatter, shatter * rr(0.4, 0.8), (this.z[i] - c.z) * 0.3 + rr(-2, 2) * shatter, null, 'blast');
      n++;
    }
    return n;
  }
  private unstone(i: number): void {
    if (!this.stone[i]) return;
    this.stone[i] = 0;
    this.hideP[i] = this.stoneCol[i * 2];
    this.patchP[i] = this.stoneCol[i * 2 + 1];
  }
  total = 0;
  // ── render ──
  private baked: BakedAnimals | null = null;
  private liveData: Float32Array | null = null;
  private liveTex: THREE.DataTexture | null = null;
  private liveDirty = false;
  private renders: (SpRender | null)[] = [];
  private blob: THREE.InstancedMesh | null = null;
  private blobN = 0;
  private blobMat: THREE.MeshBasicMaterial | null = null;
  private blobGeo: THREE.BufferGeometry | null = null;
  rags: QuadRags | null = null;
  /** Live row of a ragdoll body = its index; rows ≥ ragCap are get-up blend slots. */
  private ragCap = 32;
  private readonly blendOwner = new Int16Array(16).fill(-1);
  private readonly blendT = new Float32Array(16);
  /** Animal clock (game time). */
  t = 0;
  private perfId = -1;
  private ticksId = -1;
  readonly stats = { launched: 0, ragdolls: 0, tumbles: 0, stampedes: 0, carHits: 0, fences: 0, people: 0, coops: 0, record: 0 };
  // player snapshot (per frame)
  private meX = 0;
  private meY = 0;
  private meZ = 0;
  private meVX = 0;
  private meVZ = 0;
  private meSpeed = 0;
  private meMode = 'car';
  private meAgl = 0;
  private meOk = false;
  // car sweep (fixed step)
  private hasPrev = false;
  private readonly prevT = new THREE.Vector3();
  private readonly prevQ = new THREE.Quaternion();
  private readonly rbT = { x: 0, y: 0, z: 0 };
  private readonly rbQ = { x: 0, y: 0, z: 0, w: 1 };
  private readonly rbL = { x: 0, y: 0, z: 0 };
  // wild herds (W03 fauna lists, B07 savanna) streamed by cell
  private readonly wildCells = new Map<string, number[]>();
  private wildT = 2;
  voices: AnimalVoices | null = null;
  private rumble = 0;
  private rumbleSent = 0;
  /** Big-hit slow-mo (real seconds left) + cooldown. */
  private slowT = 0;
  private slowCd = 0;
  private toastT = 0;
  private recentBlasts = new Float64Array(4 * 8);
  private recentN = 0;
  private recentI = 0;

  constructor(private ctx: GameContext) {
    for (let i = CAP - 1; i >= 0; i--) this.freeList.push(i);
  }

  // ═══════════════════════════════ init / dispose ═══════════════════════════════
  init(): void {
    const ctx = this.ctx;
    const mobile = ctx.quality.isMobile;
    this.ragCap = mobile ? 24 : ctx.quality.level === 'low' ? 24 : 48;
    const baked = bakeAnimals();
    this.baked = baked;
    const liveRows = this.ragCap + this.blendOwner.length;
    this.liveData = new Float32Array(LIVE_WIDTH * 4 * liveRows);
    const live = new THREE.DataTexture(this.liveData, LIVE_WIDTH, liveRows, THREE.RGBAFormat, THREE.FloatType);
    live.magFilter = THREE.NearestFilter;
    live.minFilter = THREE.NearestFilter;
    live.generateMipmaps = false;
    live.needsUpdate = true;
    this.liveTex = live;
    this.rags = new QuadRags(this.ragCap, this.liveData);
    const warm: Parameters<typeof warmMaterials>[1] = [];
    SPECIES_IDS.forEach((id, si) => {
      const sp = SPECIES[id];
      const rig = RIGS[id] ?? null;
      const cap = id === 'chicken' ? 260 : 220;
      const hornHide = rig ? rig.headC.clone() : new THREE.Vector3();
      const mat = makeAnimalMaterial({ tex: baked.texture, live, sp, chicken: !!sp.rigid, hornHide, bellyY: rig ? rig.belly + sp.depth * 0.35 : 0.2 });
      const mk = (g0: THREE.BufferGeometry, name: string, n: number): Draw => {
        g0.deleteAttribute('normal');
        const g = mergeVertices(g0, 1e-5);
        g0.dispose();
        const iA = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4).setUsage(THREE.DynamicDrawUsage);
        const iB = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4).setUsage(THREE.DynamicDrawUsage);
        const iL = new THREE.InstancedBufferAttribute(new Float32Array(n * 4), 4).setUsage(THREE.DynamicDrawUsage);
        for (let k = 0; k < n; k++) iB.array[k * 4 + 3] = -1;
        g.setAttribute('iAnimA', iA);
        g.setAttribute('iAnimB', iB);
        g.setAttribute('iLook', iL);
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e7);
        const mesh = new THREE.InstancedMesh(g, mat, n);
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        mesh.name = name;
        mesh.frustumCulled = false;
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        mesh.matrixAutoUpdate = false;
        mesh.count = 0;
        mesh.visible = false;
        mesh.userData.noOriginShift = true;
        mesh.userData.owner = 'animals';
        ctx.engine.scene.add(mesh);
        return { mesh, iA, iB, iL, n: 0, cap: n };
      };
      const full = mk(rig ? animalGeometry(rig) : chickenGeometry(), `animals.${id}`, cap);
      const lod = rig ? mk(animalLodGeometry(rig), `animals.${id}.lod`, cap) : null;
      this.renders[si] = { full, lod, mat, geos: [full.mesh.geometry, ...(lod ? [lod.mesh.geometry] : [])] };
      if (si === 0 || sp.rigid) warm.push({ material: mat, instanced: true, geometry: full.mesh.geometry });
    });
    // blob shadows (one draw for every animal)
    const bg = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.blobGeo = bg;
    this.blobMat = makeBlobMaterial();
    const blob = new THREE.InstancedMesh(bg, this.blobMat, CAP);
    blob.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    blob.setColorAt(0, new THREE.Color(1, 1, 1));
    blob.instanceColor!.setUsage(THREE.DynamicDrawUsage);
    blob.name = 'animals.blobs';
    blob.frustumCulled = false;
    blob.castShadow = false;
    blob.receiveShadow = true; // = the warm-up variant
    blob.matrixAutoUpdate = false;
    blob.renderOrder = 2;
    blob.count = 0;
    blob.visible = false;
    blob.userData.noOriginShift = true;
    blob.userData.owner = 'animals';
    ctx.engine.scene.add(blob);
    this.blob = blob;
    warm.push({ material: this.blobMat, instanced: 'color', geometry: bg });
    try {
      warmMaterials(ctx, warm);
    } catch (err) {
      reportError('[animals] herd warm-up failed', err);
    }
    this.perfId = ctx.perf.id('animals.herds');
    this.ticksId = ctx.perf.id('animals.boids');
  }

  dispose(): void {
    for (const r of this.renders) {
      if (!r) continue;
      for (const d of [r.full, r.lod]) d?.mesh.removeFromParent();
      for (const g of r.geos) g.dispose();
      r.mat.dispose();
    }
    this.renders = [];
    this.blob?.removeFromParent();
    this.blobGeo?.dispose();
    this.blobMat?.dispose();
    this.blob = null;
    this.baked?.texture.dispose();
    this.liveTex?.dispose();
    this.baked = null;
    this.liveTex = null;
    this.herds.length = 0;
    this.used.fill(0);
    this.total = 0;
  }

  // ═══════════════════════════════ budget / queries ═══════════════════════════════
  budget(): number {
    return Math.min(CAP, herdBudget(this.ctx.quality.level, this.ctx.quality.isMobile));
  }

  byId(id: number): Herd | null {
    for (const h of this.herds) if (h.id === id) return h;
    return null;
  }

  info(h: Herd): HerdInfo {
    const o = this.ctx.origin.offset;
    let rag = 0;
    for (const i of h.members) if (this.st[i] === AST.rag || this.st[i] === AST.tumble) rag++;
    return {
      id: h.id, species: h.species, count: h.members.length, ax: Math.round(h.mx + o.x), az: Math.round(h.mz + o.z),
      stampede: h.stampT > 0, flying: rag, owner: h.owner, wild: !!h.wild,
    };
  }

  get ragdolls(): number {
    let n = 0;
    for (let i = 0; i < CAP; i++) if (this.used[i] && (this.st[i] === AST.rag || this.st[i] === AST.tumble)) n++;
    return n;
  }

  groundAt(x: number, z: number): number {
    let g = 0;
    try {
      g = this.ctx.world.groundHeightAt(x, z);
      if (!Number.isFinite(g)) g = 0;
    } catch {
      g = 0;
    }
    return g;
  }

  private readonly groundFn = (x: number, z: number): number => this.groundAt(x, z);

  // ═══════════════════════════════ add / remove ═══════════════════════════════
  add(o: HerdSpawn & { wild?: string }): Herd | null {
    const species = (o.species ?? o.kind) as HerdSpecies;
    const sp = SPECIES[species];
    if (!sp || !this.baked || !ANIMALS.herds) return null;
    const budget = this.budget();
    let want = Math.max(1, Math.round(o.count));
    if (!o.wild) {
      // asked-for herds push wild ones out
      for (let i = this.herds.length - 1; i >= 0 && this.total + want > budget; i--) if (this.herds[i].wild) this.remove(this.herds[i]);
    } else if (this.total + want > budget * ANIMALS.wildShare) want = Math.floor(budget * ANIMALS.wildShare - this.total);
    want = Math.min(want, budget - this.total, this.freeList.length);
    if (want < 1) return null;
    const h = new Herd();
    h.id = this.nextId++;
    h.species = species;
    h.sp = sp;
    h.spIdx = SPECIES_IDS.indexOf(species);
    h.rig = RIGS[species] ?? null;
    h.owner = o.owner ?? '';
    h.wild = o.wild ?? null;
    h.seed = (o.seed ?? Math.floor(Math.random() * 1e9)) >>> 0;
    h.cx = o.center.x;
    h.cz = o.center.z;
    const bodyL = sp.L + sp.depth;
    if (o.hx && o.hz) {
      h.rect = true;
      h.hx = o.hx;
      h.hz = o.hz;
      h.yaw = o.yaw ?? 0;
      h.cs = Math.cos(h.yaw);
      h.sn = Math.sin(h.yaw);
      h.r = len2(o.hx, o.hz);
    } else h.r = Math.max(4, o.radius ?? Math.sqrt(want) * bodyL * 1.35);
    h.coop = o.coop ? o.coop.clone() : null;
    if (o.path && o.path.length >= 4) {
      h.path = Float64Array.from(o.path);
      h.pathI = 0;
    }
    this.refreshGrid(h, h.cx - h.r - 10, h.cz - h.r - 10, h.cx + h.r + 10, h.cz + h.r + 10);
    const R = Rng.from(h.seed, 4021);
    for (let k = 0; k < want; k++) {
      const i = this.freeList.pop()!;
      this.used[i] = 1;
      this.total++;
      this.spc[i] = h.spIdx;
      this.rsI[i] = this.baked.index[species] ?? -1;
      this.hd[i] = h.id;
      h.members.push(i);
      // a spot inside the area
      let px = h.cx, pz = h.cz;
      if (h.rect) {
        const u = R.range(-0.85, 0.85) * h.hx, v = R.range(-0.85, 0.85) * h.hz;
        px = h.cx + u * h.cs + v * h.sn;
        pz = h.cz - u * h.sn + v * h.cs;
      } else {
        const a = R.next() * TAU, d = Math.sqrt(R.next()) * h.r * 0.85;
        px += Math.cos(a) * d;
        pz += Math.sin(a) * d;
      }
      this.x[i] = px;
      this.z[i] = pz;
      this.y[i] = this.gridAt(h, px, pz);
      this.yaw[i] = R.next() * TAU;
      this.vx[i] = this.vz[i] = this.vy[i] = 0;
      this.spd[i] = 0;
      this.dvx[i] = this.dvz[i] = 0;
      this.tx[i] = px;
      this.tz[i] = pz;
      const lr = R.next();
      const look = sp.looks[pickLook(sp, lr)];
      this.hideP[i] = packHex(look[0]);
      this.patchP[i] = packHex(look[1]);
      this.seed[i] = R.next();
      this.scl[i] = R.range(0.9, 1.08) * (sp.rigid ? 1 : 1);
      let fl = (look[2] & 15) << 4;
      if (R.next() < sp.noHorns) fl |= 1;
      this.flags[i] = fl;
      this.soot[i] = 0;
      const lie = !sp.rigid && R.next() < (this.isNight() ? 0.35 : 0.08);
      this.st[i] = lie ? AST.lie : R.next() < 0.65 ? AST.graze : AST.idle;
      this.stT[i] = lie ? R.range(15, 60) : R.range(2, 18);
      this.clip[i] = lie ? CLIP.lie : this.st[i] === AST.graze ? CLIP.graze : CLIP.idle;
      this.clipT[i] = R.next() * 4;
      this.ph[i] = R.next();
      this.pclip[i] = this.clip[i];
      this.pclipT[i] = 0;
      this.fade[i] = 1;
      this.rag[i] = -1;
      this.liveB[i] = -1;
      this.daze[i] = 0;
      this.hitCd[i] = 0;
      this.rearT[i] = 0;
      this.peck[i] = 0;
      this.flap[i] = 0;
      this.qx[i] = this.qy[i] = this.qz[i] = 0;
      this.qw[i] = 1;
    }
    h.count0 = want;
    this.herds.push(h);
    this.tickHerd(h, 0.1);
    return h;
  }

  remove(h: Herd): void {
    for (const i of h.members) this.freeAnimal(i);
    h.members.length = 0;
    const k = this.herds.indexOf(h);
    if (k >= 0) this.herds.splice(k, 1);
  }

  private freeAnimal(i: number): void {
    if (!this.used[i]) return;
    this.stone[i] = 0; // T2 hook (T2-N13-b)
    if (this.rag[i] >= 0 && this.rags) this.rags.bodies[this.rag[i]].active = false;
    this.rag[i] = -1;
    this.releaseBlend(i);
    this.used[i] = 0;
    this.hd[i] = -1;
    this.total--;
    this.freeList.push(i);
  }

  /** Quality went down: drop the farthest wild herds until the budget fits. */
  fitBudget(): void {
    const cap = this.budget();
    const cam = this.ctx.engine.camera.position;
    while (this.total > cap) {
      let worst: Herd | null = null, wd = -1;
      for (const h of this.herds) {
        if (!h.wild) continue;
        const d = len2(h.mx - cam.x, h.mz - cam.z);
        if (d > wd) {
          wd = d;
          worst = h;
        }
      }
      if (!worst) break;
      this.remove(worst);
    }
  }

  clear(wildToo = true): number {
    let n = 0;
    for (let k = this.herds.length - 1; k >= 0; k--) {
      const h = this.herds[k];
      if (!wildToo && h.wild) continue;
      this.remove(h);
      n++;
    }
    if (wildToo) this.wildCells.clear();
    return n;
  }

  // ═══════════════════════════════ ground grid ═══════════════════════════════
  private refreshGrid(h: Herd, x0: number, z0: number, x1: number, z1: number): void {
    const cam = this.ctx.engine.camera.position;
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const n = len2(cx - cam.x, cz - cam.z) > 350 ? 5 : GRID;
    const span = Math.max(x1 - x0, z1 - z0, 16);
    const step = span / (n - 1);
    h.gn = n;
    h.gx0 = cx - span / 2;
    h.gz0 = cz - span / 2;
    h.gstep = step;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) h.grid[j * n + i] = this.groundAt(h.gx0 + i * step, h.gz0 + j * step);
    h.gridOk = true;
  }

  /** Bilinear ground from the herd grid (direct sample outside it). Writes the slope into _gs. */
  private gridAt(h: Herd, x: number, z: number): number {
    const fx = (x - h.gx0) / h.gstep, fz = (z - h.gz0) / h.gstep;
    const n = h.gn;
    if (!(fx >= 0 && fz >= 0 && fx < n - 1 && fz < n - 1)) {
      this.gsX = 0;
      this.gsZ = 0;
      return this.groundAt(x, z);
    }
    const i = Math.floor(fx), j = Math.floor(fz);
    const u = fx - i, v = fz - j;
    const g = h.grid;
    const a = g[j * n + i], b = g[j * n + i + 1], c = g[(j + 1) * n + i], d = g[(j + 1) * n + i + 1];
    this.gsX = ((b - a) * (1 - v) + (d - c) * v) / h.gstep;
    this.gsZ = ((c - a) * (1 - u) + (d - b) * u) / h.gstep;
    return a * (1 - u) * (1 - v) + b * u * (1 - v) + c * (1 - u) * v + d * u * v;
  }
  private gsX = 0;
  private gsZ = 0;

  // ═══════════════════════════════ scares ═══════════════════════════════
  /** Start (or refresh) a stampede of herd h away from (x, z) LOCAL. */
  stampede(h: Herd, fx: number, fz: number, strength = 1, dirX?: number, dirZ?: number): void {
    if (!h.members.length) return;
    let dx = dirX ?? h.mx - fx, dz = dirZ ?? h.mz - fz;
    const l = len2(dx, dz);
    if (l < 0.01) {
      const a = Math.random() * TAU;
      dx = Math.cos(a);
      dz = Math.sin(a);
    } else {
      dx /= l;
      dz /= l;
    }
    const fresh = h.stampT <= 0;
    h.stampT = Math.max(h.stampT, rr(8, 20) * Math.min(1, 0.5 + strength * 0.5));
    h.sdx = dx;
    h.sdz = dz;
    h.calm = false;
    h.quiet = 0;
    if (fresh) {
      this.stats.stampedes++;
      const sp = h.sp;
      for (const i of h.members) {
        const s = this.st[i];
        if (s === AST.rag || s === AST.tumble || s === AST.getUp) continue;
        if ((sp.id === 'horse' || sp.id === 'strider') && s !== AST.lie && Math.random() < 0.28) {
          this.st[i] = AST.rear;
          this.rearT[i] = CLIP_DUR[CLIP.rear] * 0.9;
        } else if (s === AST.lie) {
          // jump up fast
          this.st[i] = AST.getUp;
          this.clipT[i] = CLIP_DUR[CLIP.getUp] * 0.25;
        } else this.st[i] = AST.flee;
        this.stT[i] = rr(0, 0.4);
      }
      this.voices?.chorus(h.sp.voice, h.mx, this.y[h.members[0]] ?? 0, h.mz, Math.min(6, h.members.length));
      this.ctx.events.emit('animals.stampede', { position: _ev.set(h.mx, this.y[h.members[0]] ?? 0, h.mz), species: h.species, count: h.members.length });
    }
  }

  /** Stampede every herd with a member within r of (x, z). Returns the number of herds. */
  scareAt(x: number, z: number, r: number, strength = 1): number {
    let n = 0;
    for (const h of this.herds) {
      if (h.maxX < x - r || h.minX > x + r || h.maxZ < z - r || h.minZ > z + r) continue;
      let near = false;
      for (const i of h.members) {
        if ((this.x[i] - x) ** 2 + (this.z[i] - z) ** 2 < r * r) {
          near = true;
          break;
        }
      }
      if (!near) continue;
      this.stampede(h, x, z, strength);
      n++;
    }
    return n;
  }

  /**
   * A blast at `c` (LOCAL): animals within `r` fly (radial, `speed` m/s at the centre falling off, up-biased),
   * herds within `scare` stampede. Returns animals launched.
   */
  blast(c: THREE.Vector3, r: number, speed: number, scare: number, upBias = 0.55, src: 'blast' | 'hero' = 'blast'): number {
    // dedupe the legacy `explosion` echo of a D01 hit in the same frame
    for (let k = 0; k < this.recentN; k++) {
      const o = k * 4;
      if (this.recentBlasts[o + 3] === this.t && Math.abs(this.recentBlasts[o] - c.x) < 1.5 && Math.abs(this.recentBlasts[o + 2] - c.z) < 1.5) return 0;
    }
    this.recentI = (this.recentI + 1) % 8;
    if (this.recentN < 8) this.recentN++;
    const o = this.recentI * 4;
    this.recentBlasts[o] = c.x;
    this.recentBlasts[o + 1] = c.y;
    this.recentBlasts[o + 2] = c.z;
    this.recentBlasts[o + 3] = this.t;
    let n = 0;
    for (const h of this.herds) {
      const R = Math.max(r, scare);
      if (h.maxX < c.x - R || h.minX > c.x + R || h.maxZ < c.z - R || h.minZ > c.z + R) continue;
      for (const i of h.members) {
        const dx = this.x[i] - c.x, dz = this.z[i] - c.z, dy = this.y[i] + h.sp.H * 0.5 - c.y;
        const d = Math.sqrt(dx * dx + dz * dz + dy * dy * 0.5);
        if (d > r) continue;
        const k = 1 - d / r;
        const v = speed * (0.35 + 0.65 * k) * (0.85 + Math.random() * 0.3) * Math.min(1.6, Math.pow(450 / Math.max(2.5, h.sp.mass), 0.18));
        const hl = len2(dx, dz) || 1;
        const vh = v * (1 - upBias * 0.6);
        if (src === 'blast' && k > 0.55) this.soot[i] = Math.min(15, this.soot[i] + Math.round(k * 12));
        this.launch(i, (dx / hl) * vh, v * upBias + 2, (dz / hl) * vh, null, src);
        n++;
      }
      if (scare > 0) this.stampede(h, c.x, c.z, 1);
    }
    return n;
  }

  /** A dust cloud rolls behind a galloping herd near the camera. */
  private stampedeDust(h: Herd, dtT: number): void {
    h.dustT -= dtT;
    if (h.dustT > 0 || !h.members.length) return;
    const cam = this.ctx.engine.camera.position;
    const d = len2(h.mx - cam.x, h.mz - cam.z);
    if (d > 420) return;
    h.dustT = 0.22 / ANIMALS.dust;
    const i = h.members[Math.floor(Math.random() * h.members.length)];
    if (this.st[i] !== AST.flee || this.spd[i] < 5) return;
    const k = Math.min(1.6, 0.5 + h.sp.mass / 600) * Math.min(1.5, 0.6 + h.members.length / 30);
    _ev.set(this.x[i] - Math.sin(this.yaw[i]) * h.sp.L, this.y[i] + 0.2, this.z[i] - Math.cos(this.yaw[i]) * h.sp.L);
    this.ctx.fx.dust?.(_ev, k, 0xcdb48e);
  }

  /** Horns further out: heads up (no stampede). */
  alertAt(x: number, z: number, r: number): void {
    for (const h of this.herds) {
      if (h.stampT > 0 || h.maxX < x - r || h.minX > x + r || h.maxZ < z - r || h.minZ > z + r) continue;
      for (const i of h.members) {
        const s = this.st[i];
        if (s !== AST.graze && s !== AST.idle && s !== AST.walk) continue;
        if ((this.x[i] - x) ** 2 + (this.z[i] - z) ** 2 > r * r) continue;
        this.st[i] = AST.alert;
        this.stT[i] = rr(2, 4.5);
      }
    }
  }

  /**
   * A direct hit (hero punch / ki blast / smash, a weapon impact, a bullet, a beam): animals within r of the point (or
   * of the beam segment p + dir·[0, len]) fly along dir (radially without one) at ~speed m/s.
   */
  hitAt(p: THREE.Vector3, r: number, speed: number, dir: THREE.Vector3 | null, len = 0): number {
    let n = 0;
    const reach = r + len + 3;
    for (const h of this.herds) {
      if (h.maxX < p.x - reach || h.minX > p.x + reach || h.maxZ < p.z - reach || h.minZ > p.z + reach) continue;
      let hit = 0;
      for (const i of h.members) {
        const s = this.st[i];
        const cyy = this.y[i] + h.sp.H * 0.55 * this.scl[i];
        let dx = this.x[i] - p.x, dy = cyy - p.y, dz = this.z[i] - p.z;
        if (dir && len > 0) {
          const t = Math.max(0, Math.min(len, dx * dir.x + dy * dir.y + dz * dir.z));
          dx -= dir.x * t;
          dy -= dir.y * t;
          dz -= dir.z * t;
        }
        const rr2 = (r + h.sp.W) ** 2;
        if (dx * dx + dy * dy + dz * dz > rr2 || s === AST.rag && speed < 10) continue;
        let ux = dx, uy = 0.35, uz = dz;
        if (dir) {
          ux = dir.x;
          uy = Math.max(0.3, dir.y + 0.35);
          uz = dir.z;
        }
        const l = Math.sqrt(ux * ux + uy * uy + uz * uz) || 1;
        const v = speed * Math.min(1.5, Math.pow(450 / Math.max(2.5, h.sp.mass), 0.2));
        _hit.set(this.x[i], cyy, this.z[i]);
        this.launch(i, (ux / l) * v, (uy / l) * v + 1.5, (uz / l) * v, _hit, 'hero');
        hit++;
      }
      n += hit;
      if (hit) this.stampede(h, p.x, p.z, 1);
    }
    return n;
  }

  /** F02 shock front: animals in the horizontal annulus [inner, outer] fly outward at dv m/s. */
  ringLaunch(c: THREE.Vector3, inner: number, outer: number, dv: number): number {
    let n = 0;
    const i2 = inner * inner, o2 = outer * outer;
    for (const h of this.herds) {
      if (h.maxX < c.x - outer || h.minX > c.x + outer || h.maxZ < c.z - outer || h.minZ > c.z + outer) continue;
      let hit = 0;
      for (const i of h.members) {
        const dx = this.x[i] - c.x, dz = this.z[i] - c.z, d2 = dx * dx + dz * dz;
        if (d2 < i2 || d2 > o2) continue;
        const d = Math.sqrt(d2) || 1;
        const v = dv * (0.85 + Math.random() * 0.3) * Math.min(1.5, Math.pow(450 / Math.max(2.5, h.sp.mass), 0.15));
        this.launch(i, (dx / d) * v, v * 0.45 + 2, (dz / d) * v, null, 'blast');
        hit++;
      }
      n += hit;
      if (hit) this.stampede(h, c.x, c.z, 1);
    }
    return n;
  }

  // T2 hook (T2-N07-b): wormhole gates. visit(prev, now, out) → true = carry the animal through: points × out.m (rigid,
  // LOCAL: the verlet velocity turns with it), then + out.dv m/s. Walkers swallowed by a hole are launched first.
  portalPass(visit: (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, out: { m: THREE.Matrix4; dv: THREE.Vector3 }) => boolean, out: { m: THREE.Matrix4; dv: THREE.Vector3 }): number {
    let n = 0;
    for (const h of this.herds) {
      for (const i of h.members) {
        let B = this.st[i] === AST.rag && this.rag[i] >= 0 && this.rags ? this.rags.bodies[this.rag[i]] : null;
        const tum = this.st[i] === AST.tumble;
        const x = B ? B.p[0] : this.x[i], y = B ? B.p[1] : this.y[i], z = B ? B.p[2] : this.z[i];
        const x0 = B ? B.q[0] : tum ? x - this.vx[i] / 60 : x, y0 = B ? B.q[1] : tum ? y - this.vy[i] / 60 : y, z0 = B ? B.q[2] : tum ? z - this.vz[i] / 60 : z;
        if (!visit(x0, y0, z0, x, y, z, out)) continue;
        if (!B && !tum) {
          this.launch(i, 0, -3, 0, null, 'blast');
          B = this.st[i] === AST.rag && this.rag[i] >= 0 && this.rags ? this.rags.bodies[this.rag[i]] : null;
          if (!B && this.st[i] !== AST.tumble) continue;
        }
        const e = out.m.elements, dv = out.dv;
        if (B) {
          for (let k = 0; k < B.p.length; k += 3) {
            for (let s = 0; s < 2; s++) {
              const A = s ? B.q : B.p;
              const px = A[k], py = A[k + 1], pz = A[k + 2];
              A[k] = e[0] * px + e[4] * py + e[8] * pz + e[12];
              A[k + 1] = e[1] * px + e[5] * py + e[9] * pz + e[13];
              A[k + 2] = e[2] * px + e[6] * py + e[10] * pz + e[14];
            }
            B.q[k] -= dv.x / 60;
            B.q[k + 1] -= dv.y / 60;
            B.q[k + 2] -= dv.z / 60;
          }
          B.gStep = 99;
          B.settled = false;
        } else {
          const px = this.x[i], py = this.y[i], pz = this.z[i], vx = this.vx[i], vy = this.vy[i], vz = this.vz[i];
          this.x[i] = e[0] * px + e[4] * py + e[8] * pz + e[12];
          this.y[i] = e[1] * px + e[5] * py + e[9] * pz + e[13];
          this.z[i] = e[2] * px + e[6] * py + e[10] * pz + e[14];
          this.vx[i] = e[0] * vx + e[4] * vy + e[8] * vz + dv.x;
          this.vy[i] = e[1] * vx + e[5] * vy + e[9] * vz + dv.y;
          this.vz[i] = e[2] * vx + e[6] * vy + e[10] * vz + dv.z;
        }
        n++;
      }
    }
    return n;
  }

  // T4 hook (F07): tornado vortex: every animal within r (horizontal) of (cx, cz) gets field()'s velocity change.
  vortex(cx: number, cz: number, r: number, field: (x: number, y: number, z: number, vx: number, vy: number, vz: number, out: THREE.Vector3) => boolean): number {
    let n = 0;
    for (const h of this.herds) {
      for (const i of h.members) {
        const B = this.st[i] === AST.rag && this.rag[i] >= 0 && this.rags ? this.rags.bodies[this.rag[i]] : null;
        const x = B ? B.p[0] : this.x[i], y = B ? B.p[1] : this.y[i], z = B ? B.p[2] : this.z[i];
        const dx = x - cx, dz = z - cz;
        if (dx * dx + dz * dz > r * r) continue;
        const tum = this.st[i] === AST.tumble;
        const vx = B ? (B.p[0] - B.q[0]) * 60 : tum ? this.vx[i] : 0;
        const vy = B ? (B.p[1] - B.q[1]) * 60 : tum ? this.vy[i] : 0;
        const vz = B ? (B.p[2] - B.q[2]) * 60 : tum ? this.vz[i] : 0;
        if (!field(x, y, z, vx, vy, vz, _ev)) continue;
        this.launch(i, _ev.x, _ev.y, _ev.z, null, 'blast');
        n++;
      }
    }
    return n;
  }

  /** Throw the animals within r of c outward at ~speed m/s (commands, other features). */
  launchAt(c: THREE.Vector3, r: number, speed: number): number {
    return this.blast(c, r, speed, r * 4, 0.6, 'hero');
  }

  /**
   * A loose animal at any height (LOCAL feet position), launched as a ragdoll (tumble for chickens) at vel m/s.
   * It becomes a herd of 1 grazing wherever it lands. Returns the herd (null = refused: budget, feature off).
   */
  spawnLoose(species: HerdSpecies, x: number, y: number, z: number, vx: number, vy: number, vz: number, owner = 'loose', seed?: number): Herd | null {
    const h = this.add({ species, count: 1, center: _w.set(x, y, z), radius: 6, owner, seed });
    const i = h?.members[0];
    if (!h || i === undefined) return null;
    h.loose = true;
    this.x[i] = x;
    this.y[i] = y;
    this.z[i] = z;
    this.tx[i] = x;
    this.tz[i] = z;
    this.launch(i, vx, vy, vz, null, 'hero');
    return h;
  }

  /** spawnLoose landed: the herd's pasture moves under the animal. */
  private landLoose(h: Herd, x: number, z: number): void {
    if (!h.loose) return;
    h.loose = false;
    h.cx = x;
    h.cz = z;
    h.quiet = 0;
    h.gridOk = false;
  }

  // T7 hook (X07-b): the gravity gun lifts ONE animal into its ragdoll (or tumble) — launch is private. LOCAL m/s.
  launchOne(i: number, vx: number, vy: number, vz: number): void {
    this.launch(i, vx, vy, vz, null, 'hero');
  }

  // ═══════════════════════════════ launch / ragdolls ═══════════════════════════════
  private launch(i: number, vx: number, vy: number, vz: number, hit: THREE.Vector3 | null, src: string): void {
    if (!this.used[i] || !this.baked) return;
    this.unstone(i); // T2 hook (T2-N13-b): a hit breaks the stone
    const h = this.byId(this.hd[i]);
    if (!h) return;
    const sp = h.sp;
    const st = this.st[i];
    this.stats.launched++;
    // already flying: kick it again
    if (st === AST.rag && this.rag[i] >= 0) {
      this.rags!.kick(this.rags!.bodies[this.rag[i]], vx, vy, vz);
      return;
    }
    if (st === AST.tumble) {
      this.vx[i] += vx;
      this.vy[i] += vy;
      this.vz[i] += vz;
      return;
    }
    const sp2 = Math.sqrt(vx * vx + vy * vy + vz * vz);
    this.voices?.launch(sp.voice, this.x[i], this.y[i] + sp.H * 0.6, this.z[i], sp2);
    this.releaseBlend(i);
    // verlet ragdoll if a row is free (not chickens)
    const rig = h.rig;
    const bi = rig && ANIMALS.ragdolls ? this.rags!.free() : -1;
    const wx = (Math.random() - 0.5) * 6, wy = (Math.random() - 0.5) * 3, wz = (Math.random() - 0.5) * 6;
    // spin about the travel's side axis (cartwheels / somersaults)
    const hl = len2(vx, vz) || 1;
    const spin = Math.min(9, 1.5 + sp2 * 0.22);
    const sx = (vz / hl) * spin + wx * 0.3, sz = (-vx / hl) * spin + wz * 0.3;
    if (bi >= 0 && rig) {
      this.instMatrix(i, h, _m);
      const s = this.rsI[i];
      const B = this.rags!.launch(bi, ragRigOf(rig), this.scl[i], (b, out) => this.skinOf(i, s, b, out), _m, vx + this.vx[i], vy, vz + this.vz[i], sx, wy, sz, hit);
      B.animal = i;
      B.lieT = rr(ANIMALS.lieMin, ANIMALS.lieMax);
      this.rag[i] = bi;
      this.st[i] = AST.rag;
      this.stats.ragdolls++;
    } else {
      // rigid tumble (chickens, no free row)
      this.st[i] = AST.tumble;
      this.vx[i] = vx + this.vx[i];
      this.vy[i] = vy;
      this.vz[i] = vz + this.vz[i];
      this.wx[i] = sx;
      this.wy[i] = wy;
      this.wz[i] = sz;
      _q.setFromAxisAngle(_v.set(0, 1, 0), this.yaw[i]);
      this.qx[i] = _q.x;
      this.qy[i] = _q.y;
      this.qz[i] = _q.z;
      this.qw[i] = _q.w;
      this.stT[i] = 0;
      this.y[i] += 0.05;
      this.setClip(i, CLIP.tumble, 0);
      this.stats.tumbles++;
      if (sp.rigid) this.flap[i] = 1;
    }
    this.daze[i] = 1;
    if (src !== 'hero' || sp2 > 8) {
      if (h.members.length > 1 && h.stampT <= 0) this.stampede(h, this.x[i] - vx, this.z[i] - vz, 0.8);
    }
  }

  /** Current skin matrix of bone b of animal i (model space): the blend of its clip frames. */
  private skinOf(i: number, s: number, b: number, out: THREE.Matrix4): THREE.Matrix4 {
    const B = this.baked!;
    clipRows(B, s, this.clip[i], this.clipTime(i), _rows, 0);
    const d = B.data;
    const o0 = _rows[0] * QN * 12 + b * 12, o1 = _rows[1] * QN * 12 + b * 12;
    const f = _rows[2];
    const e = out.elements;
    const g = (k: number) => d[o0 + k] + (d[o1 + k] - d[o0 + k]) * f;
    e[0] = g(0);
    e[4] = g(1);
    e[8] = g(2);
    e[12] = g(3);
    e[1] = g(4);
    e[5] = g(5);
    e[9] = g(6);
    e[13] = g(7);
    e[2] = g(8);
    e[6] = g(9);
    e[10] = g(10);
    e[14] = g(11);
    e[3] = 0;
    e[7] = 0;
    e[11] = 0;
    e[15] = 1;
    return out;
  }

  private clipTime(i: number): number {
    const c = this.clip[i];
    return c === CLIP.walk || c === CLIP.trot || c === CLIP.gallop ? this.ph[i] : this.clipT[i];
  }

  /** Instance matrix of a standing / walking animal (position, yaw, slope tilt, daze roll, scale). */
  private instMatrix(i: number, h: Herd, out: THREE.Matrix4): THREE.Matrix4 {
    const yaw = this.yaw[i];
    const sy = Math.sin(yaw), cy = Math.cos(yaw);
    const gx = this.gsx[i], gz = this.gsz[i];
    const fwd = gx * sy + gz * cy, left = gx * cy - gz * sy;
    const k = h.sp.rigid ? 0.4 : 0.8;
    let roll = Math.atan(left) * k;
    if (this.daze[i] > 0) roll += Math.sin(this.t * 3.3 + this.seed[i] * 20) * 0.16 * this.daze[i];
    _e.set(-Math.atan(fwd) * k, yaw, roll, 'YXZ');
    _q.setFromEuler(_e);
    const s = this.scl[i];
    return out.compose(_p.set(this.x[i], this.y[i], this.z[i]), _q, _s.set(s, s, s));
  }

  private setClip(i: number, c: number, t: number): void {
    if (this.clip[i] === c) return;
    this.pclip[i] = this.clip[i];
    this.pclipT[i] = this.clipTime(i);
    this.fade[i] = 0;
    this.clip[i] = c;
    this.clipT[i] = t;
  }

  private releaseBlend(i: number): void {
    const r = this.liveB[i];
    if (r < 0) return;
    const k = r - this.ragCap;
    if (k >= 0 && k < this.blendOwner.length && this.blendOwner[k] === i) this.blendOwner[k] = -1;
    this.liveB[i] = -1;
  }

  /** A settled ragdoll stands up: the animal takes over at its body, blending out of the body's last pose. */
  private standUp(i: number, B: QBody, h: Herd, now: boolean): void {
    const R = this.rags!;
    const yaw = R.frame(B);
    const up = R.upY();
    // ground point under the torso
    let cx = 0, cz = 0;
    for (let k = 0; k < 4; k++) {
      cx += B.p[k * 3];
      cz += B.p[k * 3 + 2];
    }
    cx /= 4;
    cz /= 4;
    this.landLoose(h, cx, cz);
    this.x[i] = cx;
    this.z[i] = cz;
    this.y[i] = this.gridAt(h, cx, cz);
    this.gsx[i] = this.gsX;
    this.gsz[i] = this.gsZ;
    this.yaw[i] = yaw;
    this.spd[i] = 0;
    this.vx[i] = this.vz[i] = 0;
    B.active = false;
    this.rag[i] = -1;
    if (now) {
      this.st[i] = AST.idle;
      this.stT[i] = rr(1, 3);
      this.clip[i] = CLIP.idle;
      this.fade[i] = 1;
      this.daze[i] = 0;
      return;
    }
    // blend from the body's pose (re-expressed in the new instance frame) into the get-up clip
    const k = this.blendOwner.indexOf(-1);
    if (k >= 0) {
      this.blendOwner[k] = i;
      this.blendT[k] = 0;
      const row = this.ragCap + k;
      this.instMatrix(i, h, _m2);
      R.writeRow(B, row, _m2);
      this.liveB[i] = row;
      this.liveDirty = true;
    }
    this.st[i] = AST.getUp;
    this.clip[i] = CLIP.getUp;
    if (up < -0.6) this.clipT[i] = 0;
    this.clipT[i] = 0;
    this.fade[i] = this.liveB[i] >= 0 ? 0 : 1;
    this.daze[i] = 1;
  }

  // ═══════════════════════════════ fixed step: car hits + ragdolls ═══════════════════════════════
  fixedUpdate(): void {
    if (!this.baked || !this.total) {
      this.hasPrev = false;
      return;
    }
    const v = this.ctx.vehicle;
    const body = v.active && this.ctx.game.mode === 'car' ? v.chassis : null;
    _car.on = false;
    if (body) {
      const t = body.translation(this.rbT as never) as unknown as { x: number; y: number; z: number };
      const r = body.rotation(this.rbQ as never) as unknown as { x: number; y: number; z: number; w: number };
      const lv = body.linvel(this.rbL as never) as unknown as { x: number; y: number; z: number };
      const dims = v.visual?.dims;
      _car.h.set(dims ? dims.halfExtents.x : 0.95, dims ? dims.halfExtents.y : 0.7, dims ? dims.halfExtents.z : 2.2);
      const off = dims ? dims.colliderOffset : null;
      _car.q.set(r.x, r.y, r.z, r.w);
      _car.qi.copy(_car.q).invert();
      _car.c.set(off ? off.x : 0, off ? off.y : 0.55, off ? off.z : 0).applyQuaternion(_car.q).add(_v.set(t.x, t.y, t.z));
      _car.v.set(lv.x, lv.y, lv.z);
      _car.on = true;
      this.carHits(body, t, _car);
    } else this.hasPrev = false;
    const R = this.rags;
    if (R && R.activeCount) R.step(this.groundFn, _car, this.onLand);
  }

  private readonly onLand = (B: QBody, speed: number): void => {
    const i = B.animal;
    if (i < 0) return;
    const R = this.rags!;
    R.centroid(B, _v);
    const d = len2(_v.x - B.x0, _v.z - B.z0);
    if (d > this.stats.record) {
      this.stats.record = Math.round(d);
      const h = this.byIdFast(this.hd[i]);
      if (h && d >= 25 && this.t > this.toastT) {
        this.toastT = this.t + 3;
        this.ctx.events.emit('toast', { text: `${h.sp.icon} ${h.sp.name.toUpperCase()} LAUNCHED ${Math.round(d)} m!`, ms: 1800 });
      }
    }
    if (speed > 6) {
      this.voices?.thud(_v.x, _v.y, _v.z, Math.min(1, speed / 20));
      if (speed > 9) this.ctx.fx.dust?.(_v, 1.2 + Math.min(2, speed * 0.06));
    }
  };

  private carHits(body: NonNullable<GameContext['vehicle']['chassis']>, t: { x: number; y: number; z: number }, car: CarBox): void {
    if (!this.hasPrev) {
      this.prevT.set(t.x, t.y, t.z);
      this.prevQ.copy(car.q);
      this.hasPrev = true;
    }
    const move = len2(t.x - this.prevT.x, t.z - this.prevT.z);
    const samples = move > 8 ? 1 : Math.min(6, Math.max(1, Math.ceil(move / 0.35)));
    const off = _w.copy(car.c).sub(_v.set(t.x, t.y, t.z));
    for (let s = 0; s < samples; s++) {
      const f = samples === 1 ? 1 : (s + 1) / samples;
      _sweepP[s].set(t.x, t.y, t.z);
      if (f < 1) _sweepP[s].lerpVectors(this.prevT, _sweepP[s], f);
      _sweepP[s].add(off);
      _sweepQi[s].slerpQuaternions(this.prevQ, car.q, f).invert();
    }
    this.prevT.set(t.x, t.y, t.z);
    this.prevQ.copy(car.q);
    const speed = car.v.length();
    if (speed < 1.2) return;
    const reach = car.h.z + 3 + move;
    const cx = car.c.x, cz = car.c.z;
    let bumped = 0, dvx = 0, dvz = 0, dmg = 0;
    for (const h of this.herds) {
      if (h.maxX < cx - reach - 3 || h.minX > cx + reach + 3 || h.maxZ < cz - reach - 3 || h.minZ > cz + reach + 3) {
        // the coop of a chicken run
        continue;
      }
      if (h.coop && !h.coopBurst && speed > 4) {
        const dx = h.coop.x - cx, dz = h.coop.z - cz;
        if (dx * dx + dz * dz < (car.h.z + 1.5) ** 2) this.coopBurst(h);
      }
      const sp = h.sp;
      const rad = Math.max(sp.W * 1.05, 0.25);
      const halfL = (sp.L + sp.depth) * 0.42;
      for (const i of h.members) {
        if (this.hitCd[i] > 0) {
          this.hitCd[i] -= 1 / 60;
          continue;
        }
        const s = this.st[i];
        if (s === AST.rag || s === AST.tumble) continue;
        const ax = this.x[i], az = this.z[i];
        if ((ax - cx) ** 2 + (az - cz) ** 2 > (reach + halfL) ** 2) continue;
        const cyy = this.y[i] + sp.H * 0.55 * this.scl[i];
        const fx = Math.sin(this.yaw[i]) * halfL, fz = Math.cos(this.yaw[i]) * halfL;
        let hitS = -1;
        for (let k = 0; k < samples && hitS < 0; k++) {
          const P = _sweepP[k];
          for (let e = -1; e <= 1 && hitS < 0; e++) {
            const l = _v.set(ax + fx * e - P.x, cyy - P.y, az + fz * e - P.z).applyQuaternion(_sweepQi[k]);
            if (Math.abs(l.y) > car.h.y + sp.H * 0.5) continue;
            const ex = Math.max(Math.abs(l.x) - car.h.x, 0), ez = Math.max(Math.abs(l.z) - car.h.z, 0);
            if (ex * ex + ez * ez <= rad * rad) hitS = k;
          }
        }
        if (hitS < 0) continue;
        // relative speed along the car's motion
        const rvx = car.v.x - this.vx[i], rvz = car.v.z - this.vz[i];
        const rel = len2(rvx, rvz);
        if (rel < ANIMALS.hitSpeed) {
          // a nudge: step aside, alarmed
          this.hitCd[i] = 0.5;
          const ax2 = ax - cx, az2 = az - cz, al = len2(ax2, az2) || 1;
          this.x[i] += (ax2 / al) * 0.15;
          this.z[i] += (az2 / al) * 0.15;
          if (s !== AST.flee) {
            this.st[i] = AST.alert;
            this.stT[i] = 1.5;
          }
          if (h.stampT <= 0 && rel > 2) this.stampede(h, cx, cz, 0.6);
          continue;
        }
        // launch: the momentum share of the masses (a cow takes a lot out of a car)
        const M = Math.max(400, body.mass());
        const m = sp.mass * this.scl[i] ** 3;
        const k = Math.min(1.6, (1.3 * M) / (M + m));
        const hs = len2(car.v.x, car.v.z) || 1;
        const ux = car.v.x / hs, uz = car.v.z / hs;
        const side = (ax - cx) * -uz + (az - cz) * ux >= 0 ? 1 : -1;
        const lat = rel * rr(0.08, 0.22) * side;
        const up = Math.min(14, 2.5 + rel * rr(0.28, 0.42)) * (sp.mass > 300 ? 1 : 0.85);
        const lvx = car.v.x * k - uz * lat, lvz = car.v.z * k + ux * lat;
        _hit.set(ax, cyy, az);
        this.hitCd[i] = 0.4;
        this.launch(i, lvx, up, lvz, _hit, 'car');
        this.stats.carHits++;
        bumped++;
        const dv = Math.min(rel * 0.95, (m * rel * k) / M) * ANIMALS.carLoss;
        dvx -= ux * dv;
        dvz -= uz * dv;
        dmg += 0.5 * m * rel * rel * 0.0006;
        this.ctx.events.emit('animals.hit', { position: _ev.set(ax, cyy, az), species: h.species, speed: rel });
      }
    }
    if (bumped) {
      const M = body.mass();
      body.applyImpulse(_v.set(dvx * M, 0, dvz * M), true);
      if (ANIMALS.hitSlowmo > 0 && this.slowCd <= 0 && (dmg > 70 || (bumped >= 2 && speed > 15))) {
        this.slowT = ANIMALS.hitSlowmo;
        this.slowCd = 5;
        this.ctx.game.holdTimeScale('animals.hit', 0.3);
      }
      this.ctx.events.emit('vibrate', { pattern: dmg > 60 ? [60, 30, 90] : 45 });
      if (dmg >= 4) {
        const dmgApi = this.ctx.damage;
        if (dmgApi) {
          // the car's nose takes the hit (V05 dents / crumples)
          const hs = len2(car.v.x, car.v.z) || 1;
          _ev.set(car.c.x + (car.v.x / hs) * car.h.z, car.c.y, car.c.z + (car.v.z / hs) * car.h.z);
          try {
            dmgApi.apply({ position: _ev, radius: 1.2, impulse: Math.min(80, dmg * 0.3), kind: 'impact', source: 'animals', damage: Math.min(600, dmg), falloff: 'none', push: false });
          } catch (err) {
            reportError('[animals] car damage failed', err);
          }
        }
        if (dmg > 60) this.ctx.events.emit('bigMoment', { position: _ev.clone(), score: Math.min(2.4, 1 + dmg / 300), kind: 'animals.hit', radius: 12 });
      }
    }
  }

  /** Coop burst: the run's chickens + 20 more explode out of the coop in a cloud of feathers. */
  coopBurst(h: Herd): void {
    if (!h.coop || h.coopBurst) return;
    h.coopBurst = true;
    this.stats.coops++;
    const c = h.coop;
    const more = Math.max(0, ANIMALS.coopChickens - h.members.length);
    if (more > 0 && this.freeList.length) {
      const extra = this.add({ species: 'chicken', count: more, center: c, radius: 1.5, seed: h.seed + 77, owner: h.owner });
      if (extra) {
        // merge into this herd (one run)
        for (const i of extra.members) {
          this.hd[i] = h.id;
          h.members.push(i);
        }
        extra.members.length = 0;
        this.herds.splice(this.herds.indexOf(extra), 1);
      }
    }
    for (const i of h.members) {
      const a = Math.random() * TAU;
      const sp = rr(3, 7);
      const dx = this.x[i] - c.x, dz = this.z[i] - c.z, d = len2(dx, dz);
      const ux = d > 0.5 ? dx / d : Math.cos(a), uz = d > 0.5 ? dz / d : Math.sin(a);
      this.launch(i, ux * sp, rr(3, 6.5), uz * sp, null, 'blast');
    }
    _ev.set(c.x, c.y + 1, c.z);
    this.ctx.fx.debrisBurst?.({ position: _ev, velocity: _w.set(0, 5, 0), count: 46, size: 0.1, kind: 'paper' });
    this.voices?.chorus('cluck', c.x, c.y, c.z, 8);
    this.stampede(h, c.x, c.z, 1);
    this.ctx.events.emit('animals.coop', { position: _ev });
  }

  // ═══════════════════════════════ per frame ═══════════════════════════════
  update(dt: number): void {
    if (!this.baked) return;
    const ctx = this.ctx;
    ctx.perf.begin(this.perfId);
    this.t += dt;
    syncAnimalUniforms(this.t);
    const rdt = ctx.engine.realDt ?? dt;
    if (this.slowCd > 0) this.slowCd -= rdt;
    if (this.slowT > 0) {
      this.slowT -= rdt;
      if (this.slowT <= 0) ctx.game.holdTimeScale('animals.hit', null);
    }
    this.snapshotPlayer();
    // herds: boids ticks + threats
    const cam = ctx.engine.camera.position;
    const low = ctx.quality.level === 'low';
    ctx.perf.begin(this.ticksId);
    for (let k = 0; k < this.herds.length; k++) {
      const h = this.herds[k];
      if (!h.members.length) {
        this.herds.splice(k--, 1);
        continue;
      }
      const dc = len2(h.mx - cam.x, h.mz - cam.z);
      const hz = dc < 80 ? 30 : dc > 700 ? 2 : low ? 6 : 10;
      h.acc += dt;
      if (h.acc >= 1 / hz) {
        try {
          this.tickHerd(h, h.acc);
        } catch (err) {
          reportError('[animals] herd tick failed', err);
        }
        h.acc = 0;
      }
    }
    ctx.perf.end(this.ticksId);
    // animals
    let rumble = 0;
    for (let i = 0; i < CAP; i++) {
      if (!this.used[i]) continue;
      const h = this.byIdFast(this.hd[i]);
      if (!h || this.stone[i]) continue; // T2 hook (T2-N13-b): stone holds still
      this.stepAnimal(i, h, dt);
      if (this.st[i] === AST.flee && this.spd[i] > 4 && !h.sp.rigid) {
        const d2 = (this.x[i] - cam.x) ** 2 + (this.z[i] - cam.z) ** 2;
        if (d2 < 160 * 160) rumble += (h.sp.mass / 500) * (1 - Math.sqrt(d2) / 160);
      }
    }
    this.rumble += (Math.min(1, rumble / 6) - this.rumble) * Math.min(1, dt * 3);
    if (Math.abs(this.rumble - this.rumbleSent) > 0.03 || (this.rumble < 0.005 && this.rumbleSent >= 0.005)) {
      this.rumbleSent = this.rumble < 0.005 ? 0 : this.rumble;
      this.voices?.rumble(this.rumbleSent);
    }
    // ragdoll bodies: lie timers, rows
    this.updateRags(dt);
    // render
    this.render();
    ctx.perf.end(this.perfId);
  }

  private lastHerd: Herd | null = null;
  private readonly nearN = new Int32Array(SPECIES_IDS.length);
  private readonly farN = new Int32Array(SPECIES_IDS.length);
  private readonly useLod = new Uint8Array(SPECIES_IDS.length);
  private byIdFast(id: number): Herd | null {
    const l = this.lastHerd;
    if (l && l.id === id) return l;
    const h = this.byId(id);
    this.lastHerd = h;
    return h;
  }

  private snapshotPlayer(): void {
    const ctx = this.ctx;
    this.meOk = false;
    if (ctx.game.state !== 'driving') return;
    try {
      const h = ctx.control.handoff(_hand);
      this.meX = h.position.x;
      this.meY = h.position.y;
      this.meZ = h.position.z;
      this.meVX = h.velocity.x;
      this.meVZ = h.velocity.z;
      this.meSpeed = len2(h.velocity.x, h.velocity.z);
      this.meAgl = h.agl;
      this.meMode = ctx.game.mode as string;
      this.meOk = true;
    } catch {
      this.meOk = false;
    }
  }

  private isNight(): boolean {
    return (this.ctx.env.nightFactor ?? 0) > 0.55;
  }

  // ═══════════════════════════════ herd tick (boids) ═══════════════════════════════
  private tickHerd(h: Herd, dtT: number): void {
    const M = h.members;
    const sp = h.sp;
    // centroid, average velocity, bbox
    let mx = 0, mz = 0, avx = 0, avz = 0, n = 0;
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const i of M) {
      const x = this.x[i], z = this.z[i];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
      const s = this.st[i];
      if (s === AST.rag || s === AST.tumble) continue;
      mx += x;
      mz += z;
      avx += this.vx[i];
      avz += this.vz[i];
      n++;
    }
    if (n) {
      h.mx = mx / n;
      h.mz = mz / n;
      h.avx = avx / n;
      h.avz = avz / n;
    } else if (M.length) {
      h.mx = (minX + maxX) / 2;
      h.mz = (minZ + maxZ) / 2;
    }
    h.minX = minX;
    h.maxX = maxX;
    h.minZ = minZ;
    h.maxZ = maxZ;
    // ground grid follows the herd
    const m = 6;
    const g1x = h.gx0 + h.gstep * (h.gn - 1), g1z = h.gz0 + h.gstep * (h.gn - 1);
    const cam = this.ctx.engine.camera.position;
    const nearNow = h.gn < GRID && len2(h.mx - cam.x, h.mz - cam.z) < 300;
    // a loose animal still falling samples the ground directly (no 81-sample grid chasing it every tick)
    if (h.loose && M.length && (this.st[M[0]] === AST.rag || this.st[M[0]] === AST.tumble)) {
      /* grid refreshed when it lands */
    } else if (!h.gridOk || nearNow || minX < h.gx0 + m || maxX > g1x - m || minZ < h.gz0 + m || maxZ > g1z - m || (h.gn === GRID && h.gstep > Math.max(12, (maxX - minX + maxZ - minZ) / 6))) {
      const pad = h.stampT > 0 ? 40 : 14;
      this.refreshGrid(h, minX - pad, minZ - pad, maxX + pad, maxZ + pad);
    }
    h.quiet += dtT;
    if (h.stampT > 0) {
      h.stampT -= dtT;
      if (h.stampT <= 0) this.calmDown(h);
      else if (!sp.rigid && ANIMALS.dust > 0) this.stampedeDust(h, dtT);
    }
    this.threats(h);
    // wander centre drift (pastures, migration columns)
    if (!h.rect && h.stampT <= 0) {
      h.driftT -= dtT;
      if (h.path) this.followPath(h);
      else if (h.driftT <= 0) {
        h.driftT = rr(40, 90);
        if (h.quiet > 20) {
          const a = Math.random() * TAU;
          h.cx += Math.cos(a) * h.r * 0.25;
          h.cz += Math.sin(a) * h.r * 0.25;
        }
      }
    }
    // voices now and then (near the camera)
    h.voiceT -= dtT;
    if (h.voiceT <= 0) {
      h.voiceT = rr(4, 14) / Math.max(1, Math.sqrt(M.length) * 0.4);
      const cam = this.ctx.engine.camera.position;
      if ((h.mx - cam.x) ** 2 + (h.mz - cam.z) ** 2 < 140 * 140 && M.length) {
        const i = M[Math.floor(Math.random() * M.length)];
        if (this.st[i] !== AST.rag && this.st[i] !== AST.tumble) this.voices?.call(sp.voice, this.x[i], this.y[i] + sp.H, this.z[i], this.scl[i], h.stampT > 0);
      }
    }
    // per animal decisions
    const bodyL = (sp.L + sp.depth) * 1.0;
    const fleeing = h.stampT > 0;
    const sep = bodyL * (fleeing ? 2 : 1.15);
    const sep2 = sep * sep;
    const alignW = fleeing ? 0.55 : 0.1;
    let ah = len2(h.avx, h.avz);
    const ahx = ah > 0.3 ? h.avx / ah : h.sdx, ahz = ah > 0.3 ? h.avz / ah : h.sdz;
    ah = 0;
    for (let a = 0; a < M.length; a++) {
      const i = M[a];
      const s = this.st[i];
      if (s === AST.rag || s === AST.tumble || s === AST.getUp || s === AST.lie && !fleeing) {
        if (s === AST.lie) {
          this.stT[i] -= dtT;
          if (this.stT[i] <= 0) {
            this.st[i] = AST.getUp;
            this.clipT[i] = 0;
          }
        }
        continue;
      }
      // separation (O(n²) inside the herd)
      let sx = 0, sz = 0;
      const xi = this.x[i], zi = this.z[i];
      for (let b = 0; b < M.length; b++) {
        if (b === a) continue;
        const j = M[b];
        const dx = xi - this.x[j], dz = zi - this.z[j];
        const d2 = dx * dx + dz * dz;
        if (d2 < sep2 && d2 > 1e-6) {
          const w = (sep2 - d2) / sep2;
          const d = Math.sqrt(d2);
          sx += (dx / d) * w;
          sz += (dz / d) * w;
        }
      }
      let dvx = 0, dvz = 0;
      const k = 0.9 + this.seed[i] * 0.2;
      if (fleeing && s !== AST.rear) {
        if (s !== AST.flee) this.st[i] = AST.flee;
        // gallop away together: stampede heading + alignment, separation 2 body lengths, a little cohesion
        let fx = h.sdx * (1 - alignW) + ahx * alignW, fz = h.sdz * (1 - alignW) + ahz * alignW;
        if (sp.rigid) {
          // chickens scatter on their own
          const dx = xi - h.mx, dz = zi - h.mz, l = len2(dx, dz) || 1;
          fx = h.sdx * 0.5 + (dx / l) * 0.8 + (Math.random() - 0.5) * 0.6;
          fz = h.sdz * 0.5 + (dz / l) * 0.8 + (Math.random() - 0.5) * 0.6;
          if (Math.random() < dtT * 0.5 && this.y[i] <= this.gridAt(h, xi, zi) + 0.05) {
            this.vy[i] = rr(2.5, 4);
            this.flap[i] = 1;
          }
        }
        const fl = len2(fx, fz) || 1;
        const gsp = sp.gallop * k * Math.min(1, 0.55 + h.stampT * 0.15) * (0.75 + 0.25 * Math.min(1, h.stampT / 3));
        dvx = (fx / fl) * gsp + sx * gsp * 0.7;
        dvz = (fz / fl) * gsp + sz * gsp * 0.7;
        const cdx = h.mx - xi, cdz = h.mz - zi, cl = len2(cdx, cdz);
        if (cl > bodyL * 4) {
          dvx += (cdx / cl) * gsp * 0.15;
          dvz += (cdz / cl) * gsp * 0.15;
        }
        // break fences and bowl people over on the way
        if ((a & 1) === 0) this.trample(i, h, dvx, dvz);
      } else if (s === AST.flee) {
        this.st[i] = AST.walk;
        this.stT[i] = rr(3, 8);
      } else {
        this.stT[i] -= dtT;
        if (s === AST.graze || s === AST.idle || s === AST.alert) {
          if (this.stT[i] <= 0) this.pickNext(i, h);
          dvx = sx * 0.6;
          dvz = sz * 0.6;
        } else if (s === AST.walk) {
          const dx = this.tx[i] - xi, dz = this.tz[i] - zi, d = len2(dx, dz);
          const ws = sp.walk * k * (this.daze[i] > 0 ? 0.6 : 1) * (h.path ? 1.6 : 1);
          if (d < Math.max(0.8, bodyL * 0.4) || this.stT[i] < -25) {
            this.st[i] = sp.rigid ? AST.graze : Math.random() < 0.75 ? AST.graze : AST.idle;
            this.stT[i] = sp.rigid ? rr(1, 5) : rr(5, 20);
          } else {
            dvx = (dx / d) * ws + sx * ws * 0.9;
            dvz = (dz / d) * ws + sz * ws * 0.9;
          }
        }
        // soft wall: calm animals stay in their pen / pasture
        if (h.calm) {
          const inX = this.areaPull(h, xi, zi);
          if (inX) {
            dvx += this.pullX * sp.walk;
            dvz += this.pullZ * sp.walk;
            if (s !== AST.walk) {
              this.st[i] = AST.walk;
              this.stT[i] = 4;
              this.newTarget(i, h);
            }
          }
        }
        // people / the player on foot close by: step away
        if (this.meOk && (this.meMode === 'foot' || this.meMode === 'hero') && this.meSpeed < 8) {
          const dx = xi - this.meX, dz = zi - this.meZ, d2 = dx * dx + dz * dz;
          if (d2 < 36 && d2 > 0.01) {
            const d = Math.sqrt(d2);
            dvx += (dx / d) * sp.walk * 1.4;
            dvz += (dz / d) * sp.walk * 1.4;
            if (s === AST.graze || s === AST.idle) {
              this.st[i] = AST.alert;
              this.stT[i] = rr(1.5, 3);
            }
          }
        }
      }
      this.dvx[i] = dvx;
      this.dvz[i] = dvz;
    }
  }

  private pullX = 0;
  private pullZ = 0;
  /** Outside its area? Sets pullX/Z (unit, toward the inside). */
  private areaPull(h: Herd, x: number, z: number): boolean {
    const dx = x - h.cx, dz = z - h.cz;
    if (h.rect) {
      const u = dx * h.cs - dz * h.sn, v = dx * h.sn + dz * h.cs;
      if (Math.abs(u) <= h.hx && Math.abs(v) <= h.hz) return false;
      const l = len2(dx, dz) || 1;
      this.pullX = -dx / l;
      this.pullZ = -dz / l;
      return true;
    }
    const d = len2(dx, dz);
    if (d <= h.r) return false;
    this.pullX = -dx / d;
    this.pullZ = -dz / d;
    return true;
  }

  private newTarget(i: number, h: Herd): void {
    const sp = h.sp;
    if (h.rect) {
      const u = rr(-0.9, 0.9) * h.hx, v = rr(-0.9, 0.9) * h.hz;
      // mostly short walks from where it stands
      const near = Math.random() < 0.7;
      if (near) {
        const a = Math.random() * TAU, d = rr(2, 8) * (sp.rigid ? 0.4 : 1);
        let px = this.x[i] + Math.cos(a) * d, pz = this.z[i] + Math.sin(a) * d;
        if (this.areaPull(h, px, pz)) {
          px = h.cx + u * h.cs + v * h.sn;
          pz = h.cz - u * h.sn + v * h.cs;
        }
        this.tx[i] = px;
        this.tz[i] = pz;
        return;
      }
      this.tx[i] = h.cx + u * h.cs + v * h.sn;
      this.tz[i] = h.cz - u * h.sn + v * h.cs;
      return;
    }
    const a = Math.random() * TAU;
    if (Math.random() < 0.7) {
      const d = rr(2, 10) * (sp.rigid ? 0.4 : 1);
      this.tx[i] = this.x[i] + Math.cos(a) * d;
      this.tz[i] = this.z[i] + Math.sin(a) * d;
      if (!this.areaPull(h, this.tx[i], this.tz[i])) return;
    }
    const d = Math.sqrt(Math.random()) * h.r * 0.85;
    this.tx[i] = h.cx + Math.cos(a) * d;
    this.tz[i] = h.cz + Math.sin(a) * d;
  }

  private pickNext(i: number, h: Herd): void {
    const r = Math.random();
    const night = this.isNight();
    if (!h.sp.rigid && r < (night ? 0.12 : 0.03)) {
      this.st[i] = AST.lie;
      this.stT[i] = rr(20, 70);
      return;
    }
    if (r < 0.75) {
      this.st[i] = AST.walk;
      this.stT[i] = 0;
      this.newTarget(i, h);
      return;
    }
    this.st[i] = h.sp.rigid || Math.random() < 0.6 ? AST.graze : AST.idle;
    this.stT[i] = rr(3, 12);
  }

  private calmDown(h: Herd): void {
    h.stampT = 0;
    // the herd grazes where it stopped (pens stay pens if everyone is still inside)
    if (!h.rect) {
      h.cx = h.mx;
      h.cz = h.mz;
    } else {
      let outside = 0;
      for (const i of h.members) if (this.areaPull(h, this.x[i], this.z[i])) outside++;
      if (outside > h.members.length * 0.3) {
        h.rect = false;
        h.cx = h.mx;
        h.cz = h.mz;
        h.r = Math.max(h.r * 0.8, Math.sqrt(h.members.length) * (h.sp.L + h.sp.depth) * 1.5);
      }
    }
    h.calm = true;
    for (const i of h.members) {
      if (this.st[i] === AST.flee) {
        this.st[i] = AST.walk;
        this.stT[i] = 0;
        this.newTarget(i, h);
      }
    }
  }

  private followPath(h: Herd): void {
    const P = h.path!;
    const o = this.ctx.origin.offset;
    const n = P.length / 2;
    if (h.pathI >= n) return;
    const px = P[h.pathI * 2] - o.x, pz = P[h.pathI * 2 + 1] - o.z;
    if (len2(px - h.mx, pz - h.mz) < h.r * 0.6) h.pathI++;
    // the wander centre leads the column toward the next point
    const dx = px - h.mx, dz = pz - h.mz, l = len2(dx, dz) || 1;
    const lead = Math.min(l, h.r * 0.8);
    h.cx = h.mx + (dx / l) * lead;
    h.cz = h.mz + (dz / l) * lead;
  }

  /** Threats around herd h: the player's fast vehicle, a low plane, the hero dashing past. */
  private threats(h: Herd): void {
    if (!this.meOk) return;
    const sp = h.sp;
    const dx = h.mx - this.meX, dz = h.mz - this.meZ;
    const dc = len2(dx, dz);
    const mode = this.meMode;
    if (mode === 'plane' || mode === 'jet' || mode === 'heli') {
      if (this.meAgl < ANIMALS.planeScareAgl && dc < h.r + 120 && this.meSpeed > 8) this.stampede(h, this.meX, this.meZ, 1);
      return;
    }
    if (this.meSpeed < ANIMALS.scareSpeed) return;
    const R = ANIMALS.scareReach + h.r * 0.3;
    if (dc > R + h.r + 20) return;
    // nearest member within reach
    let near = false;
    for (const i of h.members) {
      if ((this.x[i] - this.meX) ** 2 + (this.z[i] - this.meZ) ** 2 < R * R) {
        near = true;
        break;
      }
    }
    if (!near) return;
    // run away from the threat and off its line
    const ux = this.meVX / (this.meSpeed || 1), uz = this.meVZ / (this.meSpeed || 1);
    const side = dx * -uz + dz * ux >= 0 ? 1 : -1;
    const ax = dx / (dc || 1), az = dz / (dc || 1);
    let fx = ax * 0.6 + -uz * side * 0.8 + ux * 0.35, fz = az * 0.6 + ux * side * 0.8 + uz * 0.35;
    const fl = len2(fx, fz) || 1;
    fx /= fl;
    fz /= fl;
    if (h.stampT <= 0 || h.quiet > 2) this.stampede(h, this.meX, this.meZ, 1, fx, fz);
    void sp;
  }

  /** A stampeding animal flattens fences and knocks people over. */
  private trample(i: number, h: Herd, dvx: number, dvz: number): void {
    const sp = h.sp;
    if (sp.rigid || this.spd[i] < 4) return;
    const ctx = this.ctx;
    _p.set(this.x[i] + Math.sin(this.yaw[i]) * sp.L * 0.6, this.y[i] + 0.6, this.z[i] + Math.cos(this.yaw[i]) * sp.L * 0.6);
    const farms = ctx.features.farms;
    if (farms?.breakFences) {
      _v.set(dvx * 0.5, 1.5, dvz * 0.5);
      try {
        const n = farms.breakFences(_p, Math.max(1.2, sp.W * 3), _v);
        if (n) this.stats.fences += n;
      } catch {
        /* farms gone */
      }
    }
    const npcs = ctx.npcs as unknown as { ragdollHit?: (x: number, y: number, z: number, r: number, vx: number, vy: number, vz: number) => number };
    if (npcs?.ragdollHit && sp.mass > 50) {
      try {
        const n = npcs.ragdollHit(_p.x, this.y[i] + 0.9, _p.z, sp.W * 2.4, this.vx[i] * 1.1, 2.5 + this.spd[i] * 0.2, this.vz[i] * 1.1);
        if (n) this.stats.people += n;
      } catch {
        /* npcs gone */
      }
    }
  }

  // ═══════════════════════════════ per-animal integration + animation ═══════════════════════════════
  private stepAnimal(i: number, h: Herd, dt: number): void {
    const sp = h.sp;
    const s = this.st[i];
    if (this.daze[i] > 0 && s !== AST.rag && s !== AST.tumble) this.daze[i] = Math.max(0, this.daze[i] - dt / ANIMALS.dazeSeconds);
    if (s === AST.rag) return;
    if (s === AST.tumble) {
      this.stepTumble(i, h, dt);
      return;
    }
    if (this.fade[i] < 1) {
      this.fade[i] = Math.min(1, this.fade[i] + dt / (this.liveB[i] >= 0 ? 0.45 : 0.28));
      if (this.fade[i] >= 1) this.releaseBlend(i);
    }
    let c: number = this.clip[i];
    if (s === AST.getUp) {
      this.spd[i] = 0;
      this.clipT[i] += dt;
      c = CLIP.getUp;
      if (this.clipT[i] >= CLIP_DUR[CLIP.getUp]) {
        this.st[i] = h.stampT > 0 ? AST.flee : AST.walk;
        this.stT[i] = 0;
        this.newTarget(i, h);
      }
    } else if (s === AST.rear) {
      this.spd[i] = Math.max(0, this.spd[i] - dt * 8);
      this.rearT[i] -= dt;
      c = CLIP.rear;
      this.clipT[i] += dt;
      if (this.rearT[i] <= 0) this.st[i] = AST.flee;
    } else if (s === AST.lie) {
      this.spd[i] = 0;
      c = CLIP.lie;
      this.clipT[i] += dt;
    } else {
      // steer toward the desired velocity: heading turns at a limited rate, speed ramps
      const dvx = this.dvx[i], dvz = this.dvz[i];
      const want = len2(dvx, dvz);
      const flee = s === AST.flee;
      if (want > 0.08) {
        const hd = Math.atan2(dvx, dvz);
        let da = hd - this.yaw[i];
        da -= Math.round(da / TAU) * TAU;
        const rate = (flee ? (sp.mass < 150 ? 4.5 : 2.6) : 1.6) * (sp.rigid ? 2.5 : 1);
        const step = rate * dt;
        this.yaw[i] += Math.max(-step, Math.min(step, da));
        const align = Math.max(0, Math.cos(da));
        const target = want * (0.25 + 0.75 * align);
        const acc = (flee ? Math.max(3, 14 - sp.mass / 70) : 2.5) * dt;
        this.spd[i] += Math.max(-acc * 1.6, Math.min(acc, target - this.spd[i]));
      } else this.spd[i] = Math.max(0, this.spd[i] - dt * 4);
      const v = this.spd[i];
      this.vx[i] = Math.sin(this.yaw[i]) * v;
      this.vz[i] = Math.cos(this.yaw[i]) * v;
      this.x[i] += this.vx[i] * dt;
      this.z[i] += this.vz[i] * dt;
      // pens are hard walls for calm animals
      if (h.calm && h.rect) {
        const dx = this.x[i] - h.cx, dz = this.z[i] - h.cz;
        let u = dx * h.cs - dz * h.sn, w = dx * h.sn + dz * h.cs;
        // only animals AT the fence (escaped ones walk back in through the broken panels)
        const ou = Math.abs(u) - h.hx - 0.5, ow = Math.abs(w) - h.hz - 0.5;
        if ((ou > 0 || ow > 0) && ou < 1.5 && ow < 1.5) {
          u = Math.max(-h.hx - 0.5, Math.min(h.hx + 0.5, u));
          w = Math.max(-h.hz - 0.5, Math.min(h.hz + 0.5, w));
          this.x[i] = h.cx + u * h.cs + w * h.sn;
          this.z[i] = h.cz - u * h.sn + w * h.cs;
        }
      }
      // clip by state / speed
      if (sp.rigid) {
        c = v > 0.08 ? CLIP.walk : CLIP.idle;
        this.ph[i] += (v / 0.35) * dt;
      } else if (s === AST.graze && v < 0.3) {
        c = CLIP.graze;
        this.clipT[i] += dt;
      } else if (s === AST.alert && v < 0.3) {
        c = CLIP.alert;
        this.clipT[i] += dt;
      } else if (v < 0.12) {
        c = CLIP.idle;
        this.clipT[i] += dt;
      } else {
        const rig = h.rig!;
        const g = v < sp.walk * 1.25 ? 0 : v < sp.trot * 1.2 ? 1 : 2;
        c = g === 0 ? CLIP.walk : g === 1 ? CLIP.trot : CLIP.gallop;
        this.ph[i] += (v / (rig.stride[g] * this.scl[i])) * dt;
        if (this.ph[i] > 1e4) this.ph[i] -= 1e4;
      }
    }
    // ground + slope (the grid's gradient tilts the body)
    const gy = this.gridAt(h, this.x[i], this.z[i]);
    this.gsx[i] = this.gsX;
    this.gsz[i] = this.gsZ;
    if (sp.rigid) {
      // chickens: little hops and glides
      if (this.vy[i] !== 0 || this.y[i] > gy + 0.01) {
        this.vy[i] -= 9.81 * dt * (this.flap[i] > 0.5 ? 0.45 : 1);
        this.y[i] += this.vy[i] * dt;
        if (this.y[i] <= gy) {
          this.y[i] = gy;
          this.vy[i] = 0;
        }
      } else this.y[i] = gy;
      const fl = this.y[i] > gy + 0.05 ? 1 : 0;
      this.flap[i] += (fl - this.flap[i]) * Math.min(1, dt * 10);
      this.peck[i] = this.st[i] === AST.graze && this.spd[i] < 0.1 ? Math.max(0, Math.sin(this.t * 7 + this.seed[i] * 30)) ** 3 : 0;
    } else this.y[i] = gy;
    if (c !== this.clip[i]) {
      const loc = (k: number) => k === CLIP.walk || k === CLIP.trot || k === CLIP.gallop;
      const prev = this.clip[i];
      this.pclip[i] = prev;
      this.pclipT[i] = loc(prev) ? this.ph[i] : this.clipT[i];
      this.fade[i] = this.liveB[i] >= 0 ? this.fade[i] : 0;
      this.clip[i] = c;
      if (!loc(c)) this.clipT[i] = c === CLIP.idle || c === CLIP.graze ? this.seed[i] * 4 : 0;
    }
  }

  /** Rigid tumble: ballistic flight with spin, bounces, then it lies (or a chicken lands on its feet). */
  private stepTumble(i: number, h: Herd, dt: number): void {
    const sp = h.sp;
    this.vy[i] -= 9.81 * dt;
    const drag = sp.rigid ? 0.6 : 0.05;
    const k = Math.max(0, 1 - drag * dt);
    this.vx[i] *= k;
    this.vz[i] *= k;
    if (sp.rigid && this.vy[i] < -2) this.vy[i] = Math.max(this.vy[i], -3.2); // flapping glide
    this.x[i] += this.vx[i] * dt;
    this.y[i] += this.vy[i] * dt;
    this.z[i] += this.vz[i] * dt;
    // spin
    const wl = Math.sqrt(this.wx[i] ** 2 + this.wy[i] ** 2 + this.wz[i] ** 2);
    if (wl > 1e-3) {
      _tq.setFromAxisAngle(_v.set(this.wx[i] / wl, this.wy[i] / wl, this.wz[i] / wl), wl * dt);
      _q.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]).premultiply(_tq).normalize();
      this.qx[i] = _q.x;
      this.qy[i] = _q.y;
      this.qz[i] = _q.z;
      this.qw[i] = _q.w;
    }
    this.clipT[i] += dt;
    const gy = this.gridAt(h, this.x[i], this.z[i]);
    if (this.y[i] <= gy) {
      this.y[i] = gy;
      const impact = -this.vy[i];
      if (impact > 3) {
        this.vy[i] = impact * 0.3;
        this.vx[i] *= 0.6;
        this.vz[i] *= 0.6;
        this.wx[i] *= 0.6;
        this.wz[i] *= 0.6;
        if (impact > 7 && !sp.rigid) this.voices?.thud(this.x[i], gy, this.z[i], Math.min(1, impact / 18));
      } else {
        // down: chickens shake it off, the others lie a while
        this.landLoose(h, this.x[i], this.z[i]);
        this.vx[i] = this.vy[i] = this.vz[i] = 0;
        this.wx[i] = this.wy[i] = this.wz[i] = 0;
        _q.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]);
        _v.set(0, 0, 1).applyQuaternion(_q);
        this.yaw[i] = Math.atan2(_v.x, _v.z);
        this.spd[i] = 0;
        if (sp.rigid) {
          this.st[i] = AST.flee;
          this.flap[i] = 0;
        } else {
          this.st[i] = AST.lie;
          this.stT[i] = rr(ANIMALS.lieMin, ANIMALS.lieMax);
          this.setClip(i, CLIP.lie, 0);
          this.fade[i] = 0.3;
        }
      }
    }
  }

  private updateRags(dt: number): void {
    const R = this.rags;
    if (!R) return;
    for (let k = 0; k < this.blendOwner.length; k++) {
      const i = this.blendOwner[k];
      if (i < 0) continue;
      this.blendT[k] += dt;
      if (!this.used[i] || this.liveB[i] !== this.ragCap + k || this.blendT[k] > 2) {
        this.blendOwner[k] = -1;
        if (this.used[i] && this.liveB[i] === this.ragCap + k) this.liveB[i] = -1;
      }
    }
    for (let b = 0; b < R.cap; b++) {
      const B = R.bodies[b];
      if (!B.active) continue;
      const i = B.animal;
      const h = i >= 0 && this.used[i] && this.rag[i] === b ? this.byIdFast(this.hd[i]) : null;
      if (!h) {
        B.active = false;
        continue;
      }
      if (!B.settled) {
        R.writeRow(B, b, null);
        this.liveDirty = true;
        // follow the body (herd bbox, culling)
        R.centroid(B, _v);
        this.x[i] = _v.x;
        this.z[i] = _v.z;
        this.y[i] = _v.y - h.sp.H * 0.5;
      } else {
        B.lieT -= dt;
        if (B.lieT <= 0) this.standUp(i, B, h, false);
      }
    }
    if (this.liveDirty && this.liveTex) {
      this.liveTex.needsUpdate = true;
      this.liveDirty = false;
    }
  }

  /** R / carReset: every flying / lying animal stands up at once (herds stay). */
  standAll(): void {
    const R = this.rags;
    for (let i = 0; i < CAP; i++) {
      if (!this.used[i]) continue;
      const h = this.byIdFast(this.hd[i]);
      if (!h) continue;
      if (this.st[i] === AST.rag && R && this.rag[i] >= 0) this.standUp(i, R.bodies[this.rag[i]], h, true);
      else if (this.st[i] === AST.tumble || this.st[i] === AST.getUp) {
        this.landLoose(h, this.x[i], this.z[i]);
        this.st[i] = AST.idle;
        this.stT[i] = rr(1, 3);
        this.y[i] = this.gridAt(h, this.x[i], this.z[i]);
        this.clip[i] = CLIP.idle;
        this.fade[i] = 1;
        this.daze[i] = 0;
        this.vx[i] = this.vy[i] = this.vz[i] = 0;
      }
      this.releaseBlend(i);
    }
  }

  // ═══════════════════════════════ render ═══════════════════════════════
  private render(): void {
    const ctx = this.ctx;
    const cam = ctx.engine.camera;
    _pv.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_pv);
    for (const r of this.renders) {
      if (!r) continue;
      r.full.n = 0;
      if (r.lod) r.lod.n = 0;
    }
    this.blobN = 0;
    const lod2 = ANIMALS.lodDistance ** 2;
    const far2 = ANIMALS.viewDistance ** 2;
    const blob2 = 140 * 140;
    const cx = cam.position.x, cy = cam.position.y, cz = cam.position.z;
    // one draw per species present: a species with animals near uses the full mesh for all of them unless enough are
    // far away to be worth a second (box LOD) draw
    const nearN = this.nearN, farN = this.farN;
    nearN.fill(0);
    farN.fill(0);
    for (let i = 0; i < CAP; i++) {
      if (!this.used[i]) continue;
      const dx = this.x[i] - cx, dy = this.y[i] - cy, dz = this.z[i] - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > far2) continue;
      if (d2 > lod2 && this.st[i] !== AST.rag) farN[this.spc[i]]++;
      else nearN[this.spc[i]]++;
    }
    const useLod = this.useLod;
    for (let k = 0; k < useLod.length; k++) useLod[k] = nearN[k] === 0 || farN[k] > ANIMALS.lodSplit ? 1 : 0;
    const blob = this.blob!;
    const bArr = blob.instanceMatrix.array as Float32Array;
    const bCol = blob.instanceColor!.array as Float32Array;
    for (let i = 0; i < CAP; i++) {
      if (!this.used[i]) continue;
      const h = this.byIdFast(this.hd[i]);
      if (!h) continue;
      const sp = h.sp;
      const dx = this.x[i] - cx, dy = this.y[i] - cy, dz = this.z[i] - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > far2) continue;
      _sphere.center.set(this.x[i], this.y[i] + sp.H * 0.5, this.z[i]);
      _sphere.radius = (sp.L + sp.depth + 0.5) * 1.2;
      if (!_frustum.intersectsSphere(_sphere)) continue;
      const R = this.renders[this.spc[i]];
      if (!R) continue;
      const st = this.st[i];
      const live = st === AST.rag && this.rag[i] >= 0;
      const D = d2 > lod2 && R.lod && useLod[this.spc[i]] && !live && this.liveB[i] < 0 ? R.lod : R.full;
      if (D.n >= D.cap) continue;
      const k = D.n++;
      // matrix
      if (live) {
        const B = this.rags!.bodies[this.rag[i]];
        _m.makeTranslation(B.ax, B.ay, B.az);
      } else if (st === AST.tumble) {
        _q.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]);
        const s = this.scl[i];
        // spin about the body centre, not the feet
        _v.set(0, sp.H * 0.5 * s, 0).applyQuaternion(_q);
        _m.compose(_p.set(this.x[i] - _v.x, this.y[i] + sp.H * 0.5 * s - _v.y, this.z[i] - _v.z), _q, _s.set(s, s, s));
      } else this.instMatrix(i, h, _m);
      _m.toArray(D.mesh.instanceMatrix.array as Float32Array, k * 16);
      const A = D.iA.array as Float32Array, Bv = D.iB.array as Float32Array, L = D.iL.array as Float32Array;
      const o = k * 4;
      if (sp.rigid) {
        // chickens: walk amount, stride phase, peck, flap
        A[o] = Math.min(1, this.spd[i] / 1.2);
        A[o + 1] = this.ph[i] % 1;
        A[o + 2] = this.peck[i];
        A[o + 3] = st === AST.tumble ? 1 : this.flap[i];
      } else if (live) {
        A[o] = A[o + 1] = A[o + 2] = 0;
        A[o + 3] = 1;
        Bv[o] = Bv[o + 1] = Bv[o + 2] = 0;
        Bv[o + 3] = this.rag[i];
      } else {
        const s = this.rsI[i];
        clipRows(this.baked!, s, this.clip[i], this.clipTime(i), A, o);
        const f = this.fade[i];
        A[o + 3] = f < 1 ? 1 - f * f * (3 - 2 * f) : 0;
        if (this.liveB[i] >= 0) {
          Bv[o] = Bv[o + 1] = Bv[o + 2] = 0;
          Bv[o + 3] = this.liveB[i];
        } else {
          if (f < 1) clipRows(this.baked!, s, this.pclip[i], this.pclipT[i], Bv, o);
          Bv[o + 3] = -1;
        }
      }
      L[o] = this.hideP[i];
      L[o + 1] = this.patchP[i];
      L[o + 2] = this.seed[i];
      L[o + 3] = this.flags[i] + this.soot[i] * 256;
      // blob shadow
      if (d2 < blob2 && this.blobN < CAP) {
        const b = this.blobN++;
        const gy = live || st === AST.tumble ? this.gridAt(h, this.x[i], this.z[i]) : this.y[i];
        const hgt = Math.max(0, (live ? this.y[i] + sp.H * 0.2 : this.y[i]) - gy);
        const fadeK = Math.max(0, 1 - hgt / 6);
        const s = this.scl[i];
        _e.set(0, this.yaw[i], 0, 'YXZ');
        _q.setFromEuler(_e);
        _m.compose(_p.set(this.x[i], gy + 0.05, this.z[i]), _q, _s.set(sp.W * 3.2 * s * (1 + hgt * 0.05), 1, (sp.L + sp.depth) * 1.25 * s));
        _m.toArray(bArr, b * 16);
        bCol[b * 3] = fadeK * (st === AST.lie ? 0.8 : 1);
        bCol[b * 3 + 1] = 0;
        bCol[b * 3 + 2] = 0;
      }
    }
    for (const r of this.renders) {
      if (!r) continue;
      for (const D of [r.full, r.lod]) {
        if (!D) continue;
        D.mesh.count = D.n;
        D.mesh.visible = D.n > 0;
        if (D.n > 0) {
          setUpdateRange(D.mesh.instanceMatrix, D.n * 16);
          setUpdateRange(D.iA, D.n * 4);
          setUpdateRange(D.iB, D.n * 4);
          setUpdateRange(D.iL, D.n * 4);
        }
      }
    }
    blob.count = this.blobN;
    blob.visible = this.blobN > 0;
    if (this.blobN > 0) {
      setUpdateRange(blob.instanceMatrix, this.blobN * 16);
      setUpdateRange(blob.instanceColor!, this.blobN * 3);
    }
  }

  // ═══════════════════════════════ origin shift ═══════════════════════════════
  shift(dx: number, dz: number): void {
    for (let i = 0; i < CAP; i++) {
      if (!this.used[i]) continue;
      this.x[i] -= dx;
      this.z[i] -= dz;
      this.tx[i] -= dx;
      this.tz[i] -= dz;
    }
    for (const h of this.herds) {
      h.cx -= dx;
      h.cz -= dz;
      h.mx -= dx;
      h.mz -= dz;
      h.minX -= dx;
      h.maxX -= dx;
      h.minZ -= dz;
      h.maxZ -= dz;
      h.gx0 -= dx;
      h.gz0 -= dz;
      if (h.coop) {
        h.coop.x -= dx;
        h.coop.z -= dz;
      }
    }
    this.rags?.shift(dx, dz);
    this.hasPrev = false;
    for (let k = 0; k < this.recentN; k++) {
      this.recentBlasts[k * 4] -= dx;
      this.recentBlasts[k * 4 + 2] -= dz;
    }
  }

  // ═══════════════════════════════ wild herds (W03 fauna, B07 savanna) ═══════════════════════════════
  /** Time for a wild-herd pass (every 0.7 s)? */
  wildDue(dt: number): boolean {
    this.wildT -= dt;
    if (this.wildT > 0) return false;
    this.wildT = 0.7;
    return true;
  }

  /** Stream wild herds by 640 m cell around the focus (deterministic per cell). */
  updateWild(focusX: number, focusZ: number, allowed: boolean): void {
    const o = this.ctx.origin.offset;
    if (!allowed || !ANIMALS.wild || !ANIMALS.herds) {
      if (this.wildCells.size) {
        for (const h of [...this.herds]) if (h.wild) this.remove(h);
        this.wildCells.clear();
      }
      return;
    }
    const C = ANIMALS.wildCell;
    const ax = focusX + o.x, az = focusZ + o.z;
    const ci = Math.floor(ax / C), cj = Math.floor(az / C);
    const R = Math.ceil(ANIMALS.wildRadius / C);
    // drop far cells (the cell's i, j are the first two entries of its list)
    this.dropAx = ax;
    this.dropAz = az;
    this.wildCells.forEach(this.dropFar);
    // add new ones (nearest first, one cell per pass: terrain samples far from the player are costly)
    let made = 0;
    for (let r = 0; r <= R && made < 1; r++) {
      for (let di = -r; di <= r && made < 1; di++) {
        for (let dj = -r; dj <= r && made < 1; dj++) {
          if (Math.max(Math.abs(di), Math.abs(dj)) !== r) continue;
          const i = ci + di, j = cj + dj;
          const key = `${i},${j}`;
          if (this.wildCells.has(key)) continue;
          const mx = (i + 0.5) * C, mz = (j + 0.5) * C;
          if (len2(mx - ax, mz - az) > ANIMALS.wildRadius + C * 0.7) continue;
          this.wildCells.set(key, this.spawnCell(i, j));
          made++;
        }
      }
    }
  }

  private dropAx = 0;
  private dropAz = 0;
  private readonly dropFar = (ids: number[], key: string): void => {
    const C = ANIMALS.wildCell;
    const mx = (ids[0] + 0.5) * C, mz = (ids[1] + 0.5) * C;
    if (len2(mx - this.dropAx, mz - this.dropAz) <= ANIMALS.wildRadius + C * 1.5) return;
    for (let k = 2; k < ids.length; k++) {
      const h = this.byId(ids[k]);
      if (h) this.remove(h);
    }
    this.wildCells.delete(key);
  };

  /** Herds of one wild cell: [i, j, herd ids…]. */
  private spawnCell(i: number, j: number): number[] {
    const ids: number[] = [i, j];
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const C = ANIMALS.wildCell;
    const cb = CONFIG.world.cityBounds;
    const R = Rng.from(CONFIG.game.seed, i, j, 7301);
    const ax = (i + 0.5) * C, az = (j + 0.5) * C;
    if (ax > cb.minX - 500 && ax < cb.maxX + 500 && az > cb.minZ - 500 && az < cb.maxZ + 500) return ids;
    let def: { key?: string; fauna?: { species: string; herdsPerKm2: number; size: [number, number] }[] } | null = null;
    try {
      def = ctx.terrain?.biomeDefAt?.(ax - o.x, az - o.z) ?? null;
    } catch {
      def = null;
    }
    const fauna = def?.fauna ?? (def?.key ? DEFAULT_FAUNA[def.key] : undefined);
    if (!fauna?.length) return ids;
    const area = (C / 1000) ** 2;
    fauna.forEach((f, k) => {
      const sp = SPECIES[f.species as HerdSpecies];
      if (!sp) return;
      const exp = f.herdsPerKm2 * area * ANIMALS.wildDensity;
      let n = Math.floor(exp) + (R.next() < exp - Math.floor(exp) ? 1 : 0);
      n = Math.min(n, 2);
      for (let q = 0; q < n; q++) {
        const px = (i + R.range(0.1, 0.9)) * C, pz = (j + R.range(0.1, 0.9)) * C;
        const size = R.int(f.size[0], f.size[1]);
        const seed = (R.next() * 4294967295) >>> 0;
        const lx = px - o.x, lz = pz - o.z;
        // dry, not on a road, not too steep
        try {
          if (ctx.world.isDeepWater?.(lx, lz)) continue;
          if (ctx.highways?.isOnHighway?.(lx, lz)) continue;
          const w = ctx.terrain?.waterAt?.(lx, lz);
          const g = this.groundAt(lx, lz);
          if (w !== null && w !== undefined && Number.isFinite(w) && w > g - 0.2) continue;
        } catch {
          continue;
        }
        const h = this.add({ species: sp.id, count: size, center: _w.set(lx, 0, lz), seed, owner: `wild ${def?.key ?? ''}`, wild: `${i},${j},${k}` });
        if (h) ids.push(h.id);
      }
    });
    return ids;
  }
}

