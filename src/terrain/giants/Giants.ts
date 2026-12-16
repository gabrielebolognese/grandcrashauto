import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { CONFIG } from '../../config';
import { G, groups, RAPIER as R } from '../../core/Physics';
import { warmMaterials } from '../../core/warm';
import type { DamageHit, DestructibleHandle } from '../../features/damage/types';
import type { GameContext } from '../../game/contracts';
import { createGiantGlowMaterial, createGiantMaterial, type GiantBandUniforms } from '../material';
import { KEY_GIANTS, type WorkerPool } from '../WorkerPool';
import { buildGiantGeometry, giantShapes, type GiantShape } from './build';
import { FALL_SAMPLES, groundAlong, newFall, stepFall, type Fall } from './fell';
import { GREC, giantRules, giantsAround, giantSite, type GiantRuleRef, type GiantsBlock } from './gen';
import { GIANT_MODELS, type GiantModel } from './models';
import { newInfo, sampleTerrain } from '../gen/height';

const INFO = newInfo();

/**
 * W04 · Giants on the horizon (main thread). Records come from the terrain workers (job 'giants': everything within
 * the horizon of a 1 km-snapped centre, every 1.5 km of travel). Three bands per model, each ONE InstancedMesh with
 * the same program: near ≤ 2.5 km (full recipe), mid ≤ 10 km (half segments, no minor parts; none on low quality),
 * far ≤ the horizon (≤ 600-tri silhouette, capped 60 / 150 / 300 nearest-and-biggest first); 300 m dithered
 * cross-fades between them (no pop), instance matrices rebuilt from ABSOLUTE records on every refresh / origin shift.
 * Near the player (≤ 1.5 km, ≤ 60 colliders): one body per giant with a collider per part (planes crash into
 * canopies, cars bounce off mushroom caps) + a D01 destructible (its HP from the rule). Dead → falls (rigid-rod
 * topple, fell.ts; D03 takes it over when it lands), crushes what it lands on, knocks over the giants in its path
 * (dominoes), or shatters. Fallen / shattered giants stay so until the world is restored (D01 restore).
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
}

/** Public API: `ctx.terrain.giants` (api.ts). */
export interface GiantsApi {
  /** Giants whose base is within r m of a LOCAL point, nearest first (r ≤ the horizon). */
  near(x: number, z: number, r: number): GiantInfo[];
  /** The n giants nearest to the camera (or to an ABSOLUTE point). */
  list(n: number, fromAx?: number, fromAz?: number): GiantInfo[];
  /** One giant by display id, 'nearest' or a kind word ('titan', 'mushroom', a biome key), nearest to the camera / point. */
  get(id: string, fromAx?: number, fromAz?: number): GiantInfo | null;
  /** Aim height (m) for a homing plane at an ABSOLUTE point within a giant's footprint (60 % of its height), else null. */
  aimAt(ax: number, az: number): number | null;
  /** Start a fall (dir = horizontal direction, ABSOLUTE frame; 0, 0 = away from the camera / point). */
  fell(id: string, dirX: number, dirZ: number, fromAx?: number, fromAz?: number): GiantInfo | null;
  /** Make sure the giants around an ABSOLUTE point are known now (a teleport: computed on the main thread, ≤ ~30 ms). */
  ensureAround(ax: number, az: number): void;
  /** S01 / W05 / Z04: draw ≤ 600-tri silhouettes of your structure type in the far band (ABSOLUTE poses). */
  registerFarModel(typeId: string, geometry: THREE.BufferGeometry, opts?: { glow?: number }): FarModelHandle;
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
  dmg: DestructibleHandle | null;
  hitT: number;
}

interface Broken {
  state: 'fallen' | 'shattered';
  dirX: number;
  dirZ: number;
  theta: number;
}

const BANDS = 3;
const CAPS = [64, 320, 360];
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
  /** D01 handles to unregister next frame (never from inside D01's own callbacks). */
  private unreg: DestructibleHandle[] = [];
  private syncX = 1e18;
  private syncZ = 1e18;
  private farModels: { id: string; mesh: THREE.InstancedMesh; inst: THREE.InstancedBufferAttribute; list: { ax: number; ay: number; az: number; yaw: number; scale: number }[] }[] = [];
  readonly stats = { sites: 0, near: 0, mid: 0, far: 0, culled: 0, glow: 0, colliders: 0, bodies: 0, falling: 0, fallen: 0, jobs: 0, jobMs: 0, drawCalls: 0, tris: 0 };

  constructor(private ctx: GameContext, private pool: WorkerPool) {
    const G2 = CONFIG.terrain.giants;
    this.band = [0, 1, 2].map(() => ({ uGBand: { value: new THREE.Vector4(-2, -1, 1e9, 2e9) }, uGDither: { value: 0 } }));
    this.band[1].uGDither.value = 1; // mid draws the complementary dither cells of near and far
    this.mats = this.band.map((b) => createGiantMaterial(b));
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
      { material: this.mats[0], instanced: 'color', geometry: g, shadow: true },
      { material: this.glowMat, instanced: 'color', geometry: this.glowMesh.geometry },
    ]);
    for (const r of giantRules()) this.modelRT(r.model);
  }

  // ─────────────────────────────── models ───────────────────────────────

  private modelRT(key: string): ModelRT | null {
    let mt = this.models.get(key);
    if (mt) return mt;
    const model = GIANT_MODELS[key];
    if (!model) return null;
    mt = { key, model, shapes: giantShapes(model), meshes: [null, null, null], inst: [null, null, null], counts: [0, 0, 0], tris: [0, 0, 0], ready: false, queued: false, sphere: null };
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
      const inst = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2);
      inst.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('aInst', inst);
      const mesh = new THREE.InstancedMesh(geo, this.mats[b], cap);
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

  // ─────────────────────────────── records ───────────────────────────────

  /** Ask the workers for the giants around the camera when it moved far enough (ABSOLUTE camera). */
  request(camX: number, camZ: number, horizon: number): void {
    const G2 = CONFIG.terrain.giants;
    const radius = horizon + 2000;
    const moved = Math.hypot(camX - this.reqX, camZ - this.reqZ);
    if (moved < G2.jobEvery && Math.abs(radius - this.reqR) < this.reqR * 0.2) {
      if (this.pendingKey >= 0 && this.pool.isPending(this.pendingKey)) this.pool.want(this.pendingKey, 950, () => ({ type: 'giants', cx: this.reqX, cz: this.reqZ, radius: this.reqR }));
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
    this.pool.want(this.pendingKey, 950, () => ({ type: 'giants', cx, cz, radius: rq }));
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
    if (on) for (const s of this.sites.values()) if (s.state !== 'falling') this.dropColliders(s);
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
    const rules = giantRules();
    const seenGen = this.gen;
    const R = b.recs;
    for (let k = 0; k < b.n; k++) {
      const o = k * GREC;
      const num = R[o];
      let s = this.sites.get(num);
      if (!s) {
        const ref = rules[R[o + 1]];
        const mt = ref ? this.modelRT(ref.model) : null;
        if (!ref || !mt) continue;
        s = this.makeSite(num, ref, mt, R[o + 2], R[o + 3], R[o + 4], R[o + 5], R[o + 6], R[o + 7]);
        this.sites.set(num, s);
      }
      s.seen = seenGen;
    }
    // forget what left the horizon (falling ones and those with colliders stay until they're done / dropped)
    for (const [num, s] of this.sites) {
      if (s.seen === seenGen || s.state === 'falling' || s.body) continue;
      this.dropSite(s);
      this.sites.delete(num);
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
      dmg: null,
      hitT: 0,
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
    if (!G2.on || this.suspended) {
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
    // falls (game time)
    this.stepPending(dt);
    if (this.falls.length) this.stepFalls(dt);
    if (this.crushQ.length) this.stepCrush();
    // band lists: on demand, when the camera moved / turned / zoomed (frustum culling), or every half second
    if (this.dirty || Math.hypot(camX - this.refX, camZ - this.refZ) > G2.refreshMove || this.frame % 30 === 0 || this.turned()) this.refresh(camX, camZ, horizon);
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
    const off = this.ctx.origin.offset;
    const far = this.scratch;
    const mid = this.scratch2;
    far.length = 0;
    mid.length = 0;
    let nNear = 0;
    let nMid = 0;
    let nFar = 0;
    for (const s of this.sites.values()) {
      const dx = s.ax - camX;
      const dz = s.az - camZ;
      s.d = Math.sqrt(dx * dx + dz * dz);
      s.slot = -1;
      s.forced = false;
      if (s.state === 'shattered' || !s.mt.ready) continue;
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
    S.falling = this.falls.length;
    S.fallen = this.broken.size;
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
    const mesh = mt.meshes[b];
    if (!mesh) return -1;
    const i = mt.counts[b];
    if (i >= CAPS[b]) return -1;
    mt.counts[b] = i + 1;
    mesh.setMatrixAt(i, this.poseOf(s, offX, offZ, _m));
    _c.setScalar(s.tint);
    mesh.setColorAt(i, _c);
    const A = mt.inst[b]!.array as Float32Array;
    A[i * 2] = force;
    A[i * 2 + 1] = s.glow ? 1 : 0.15;
    return i;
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
        const m = s.mt.model;
        const ga = m.glowAt;
        if (!ga) continue;
        this.poseOf(s, offX, offZ, _m2);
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
      const d = Math.hypot(s.ax - fx, s.az - fz);
      if ((d > G2.colliderDrop + s.ref.radius * s.scale && s.state !== 'falling') || s.state === 'shattered') this.dropColliders(s);
      else count += s.cols.length;
    }
    // build the nearest one that fits (one per call: ≤ ~3 ms for a titan's 30 parts)
    let best: Site | null = null;
    let bd = Infinity;
    for (const s of this.sites.values()) {
      if (s.body || s.state === 'shattered' || G2.colliderRadius <= 0) continue;
      const d = Math.hypot(s.ax - fx, s.az - fz) - s.ref.radius * s.scale;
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
    const sc = s.scale;
    const bounce = s.ref.rule.bounce ?? 0;
    const surface = s.mt.model.surface;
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
      } catch {
        /* degenerate shape */
      }
    }
    if (s.state === 'standing') this.register(s);
  }

  private dropColliders(s: Site): void {
    if (s.dmg) {
      this.unreg.push(s.dmg);
      s.dmg = null;
    }
    if (s.body) {
      this.ctx.physics.removeBody(s.body); // removes its colliders too
      s.body = null;
    }
    s.cols.length = 0;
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
    let l = Math.hypot(dirX, dirZ);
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
    if (this.falls.length >= CONFIG.terrain.giants.fall.maxFalling) {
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
      if (p.delay > 0 || this.falls.length >= max) continue;
      this.pendingFalls.splice(i, 1);
      i--;
      if (p.site.state === 'standing' && this.sites.get(p.site.num) === p.site) this.startFall(p.site, p.dirX, p.dirZ, p.kick);
    }
  }

  private startFall(s: Site, dirX: number, dirZ: number, kick: number): void {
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
    this.stats.falling = this.falls.length;
  }

  /** The falling rod reaches another giant in its path: that one is struck and starts to go too. */
  private dominoes(s: Site, f: Fall): void {
    const L = f.L;
    const sinT = Math.sin(f.theta);
    const cosT = Math.cos(f.theta);
    if (sinT < 0.05) return;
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
    const camD = Math.hypot(pos.x - cam.x, pos.z - cam.z);
    const SM = CONFIG.terrain.giants.impactSlowmo;
    if (SM.scale < 1 && camD < SM.within && s.height > 500) {
      this.ctx.game.holdTimeScale('giants', SM.scale);
      window.setTimeout(() => this.ctx.game.holdTimeScale('giants', null), SM.seconds * 1000);
    }
    this.ctx.events.emit('toast', { text: `🌳 ${GIANT_NAMES[s.ref.model] ?? 'Giant'} down · ${(L / 1000).toFixed(1)} km` });
  }

  private shatter(s: Site, dirX: number, dirZ: number): void {
    const off = this.ctx.origin.offset;
    s.state = 'shattered';
    s.dirX = dirX;
    s.dirZ = dirZ;
    this.broken.set(s.num, { state: 'shattered', dirX, dirZ, theta: 0 });
    this.dropColliders(s);
    this.dirty = true;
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
    this.ctx.events.emit('toast', { text: `💥 ${GIANT_NAMES[s.ref.model] ?? 'Giant'} shattered` });
  }

  /** D01 restore: every giant stands again. */
  restoreAll(): void {
    this.broken.clear();
    this.pendingFalls.length = 0;
    this.crushQ.length = 0;
    for (const s of this.falls) s.fall = null;
    this.falls.length = 0;
    for (const s of this.sites.values()) {
      if (s.state === 'standing') continue;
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
      distance: Math.hypot(dx, dz),
      bearing: ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360,
      state: s.state,
    };
  }

  near(x: number, z: number, r: number): GiantInfo[] {
    const off = this.ctx.origin.offset;
    const ax = x + off.x;
    const az = z + off.z;
    const out: { s: Site; d: number }[] = [];
    for (const s of this.sites.values()) {
      const d = Math.hypot(s.ax - ax, s.az - az);
      if (d <= r) out.push({ s, d });
    }
    out.sort((a, b) => a.d - b.d);
    return out.map((o) => this.info(o.s));
  }

  list(n: number, fromAx?: number, fromAz?: number): GiantInfo[] {
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    const fx = fromAx ?? cam.x + off.x;
    const fz = fromAz ?? cam.z + off.z;
    this.ensureAround(fx, fz);
    const out: { s: Site; d: number }[] = [];
    for (const s of this.sites.values()) out.push({ s, d: Math.hypot(s.ax - fx, s.az - fz) });
    out.sort((a, b) => a.d - b.d);
    return out.slice(0, Math.max(1, n)).map((o) => this.info(o.s, fx, fz));
  }

  ensureAround(ax: number, az: number): void {
    if (Math.hypot(ax - this.blockX, az - this.blockZ) < this.blockR - 9000) return;
    if (Math.hypot(ax - this.syncX, az - this.syncZ) < 2500) return;
    this.syncX = ax;
    this.syncZ = az;
    const b = giantsAround(ax, az, 9000, CONFIG.game.seed);
    const rules = giantRules();
    for (let k = 0; k < b.n; k++) {
      const o = k * GREC;
      const num = b.recs[o];
      if (this.sites.has(num)) continue;
      const ref = rules[b.recs[o + 1]];
      const mt = ref ? this.modelRT(ref.model) : null;
      if (!ref || !mt) continue;
      const s = this.makeSite(num, ref, mt, b.recs[o + 2], b.recs[o + 3], b.recs[o + 4], b.recs[o + 5], b.recs[o + 6], b.recs[o + 7]);
      s.seen = this.gen;
      this.sites.set(num, s);
    }
    this.dirty = true;
  }

  private find(id: string, fromAx?: number, fromAz?: number): Site | null {
    const q = String(id ?? '').toLowerCase().replace(/^giant\./, '');
    const cam = this.ctx.engine.camera.position;
    const off = this.ctx.origin.offset;
    const fx = fromAx ?? cam.x + off.x;
    const fz = fromAz ?? cam.z + off.z;
    const dist = (s: Site) => Math.hypot(s.ax - fx, s.az - fz);
    for (const s of this.sites.values()) if (s.id === q) return s;
    const any = !q || q === 'nearest' || q === 'near' || q === 'any';
    if (any || !/^[0-9a-z]{6,}$/.test(q) || !this.sites.size) this.ensureAround(fx, fz);
    // the nearest standing one (of a kind: model, its name or the biome key)
    let best: Site | null = null;
    let bd = Infinity;
    for (const s of this.sites.values()) {
      if (s.state !== 'standing') continue;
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
    // not loaded: resolve the id from the seed (fell works on any site within the horizon only)
    const num = parseInt(q, 36);
    if (Number.isFinite(num) && num > 0) {
      const rec = giantSite(num, CONFIG.game.seed);
      if (rec) {
        const ref = giantRules()[rec[1]];
        const mt = ref ? this.modelRT(ref.model) : null;
        if (ref && mt) {
          const s = this.makeSite(num, ref, mt, rec[2], rec[3], rec[4], rec[5], rec[6], rec[7]);
          this.sites.set(num, s);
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
      const d = Math.hypot(s.ax - ax, s.az - az);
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
    const p = _w.set(s.ax - off.x - (dirX / (Math.hypot(dirX, dirZ) || 1)) * r, s.ay + Math.min(40, r * 0.3), s.az - off.z - (dirZ / (Math.hypot(dirX, dirZ) || 1)) * r);
    this.ctx.fx.explosionEx?.({ position: p, radius: Math.min(80, 12 + r * 0.35), kind: 'secondary', nearSurface: 'ground', light: true });
    return this.breakSite(s, dirX, dirZ, 1) ? this.info(s, fromAx, fromAz) : null;
  }

  /** Bookkeeping for a far model type registered by another module (S01 / W05 / Z04). */
  registerFarModel(typeId: string, geometry: THREE.BufferGeometry, opts?: { glow?: number }): FarModelHandle {
    const cap = CAPS[2];
    const geo = geometry.clone();
    const n = geo.getAttribute('position').count;
    if (!geo.getAttribute('color')) geo.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(n * 3).fill(1), 3));
    if (!geo.getAttribute('normal')) geo.computeVertexNormals();
    if (!geo.getAttribute('aGlow')) geo.setAttribute('aGlow', new THREE.Float32BufferAttribute(new Float32Array(n).fill(opts?.glow ?? 0), 1));
    const inst = new THREE.InstancedBufferAttribute(new Float32Array(cap * 2), 2);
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
      A[i * 2] = 0;
      A[i * 2 + 1] = 1;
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
    this.glowMesh.geometry.dispose();
    this.glowMat.dispose();
    for (const m of this.mats) m.dispose();
    this.group.removeFromParent();
  }
}

/** Display names of the shared giant models. */
export const GIANT_NAMES: Record<string, string> = {
  titanTree: 'Titan tree',
  neonTitan: 'Neon titan',
  parasol: 'Giant mushroom',
  colossus: 'Crystal colossus',
  ribGiant: 'Bone giant',
  sentinel: 'Granite sentinel',
  berg: 'Tabular iceberg',
  monolith: 'Monolith',
};
