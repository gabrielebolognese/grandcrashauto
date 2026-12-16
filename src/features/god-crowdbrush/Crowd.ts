import * as THREE from 'three';
import { CONFIG } from '../../config';
import { setUpdateRange } from '../../core/nogc';
import { Rng } from '../../core/rng';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { PHONE_BIT, randomAppearance, type Appearance } from '../../npc/appearance';
import { CLIP, FLEE_STRIDE, type ClipInfo } from '../../npc/clips';
import { buildFar, buildMid, PART } from '../../npc/model';
import { acquireNpcSkin, releaseNpcSkin, type NpcSkin } from '../../npc/skin';
import type { RagdollReturn, RagdollSource } from '../ragdolls/types';
import { CB } from './config';
import { buildStick, makePaintedBlobMaterial, makePaintedMaterial } from './material';
import type { Placements } from './Shapes';
import type { Behaviour, StrokeDef } from './types';

/**
 * G05 · The painted people. TODO(C04): replace with CrowdManager.addPainted / removeSite when C04 lands (spec G05);
 * until then this is G05's own static crowd: T8's NPC skin + static material (clip from uNpcTime on the GPU) with
 * G05's motion block (march / loop / run on the GPU), 3 LOD meshes + blob shadows = ≤ 4 draws for 2000 people.
 *
 * Members live in contiguous slots per stroke (SoA typed arrays: the GPU source data + a little CPU state). Strokes are
 * cut into chunks of 64 for culling + LOD; the instance buffers are rewritten only when a chunk's visibility / LOD or a
 * member changes (paint, hit, fall, run), never per frame. Positions of moving members are a pure function of time
 * (`evalPos`, the same maths as the shader): the CPU evaluates them only for hits.
 */

const CH = 64;
const S_FREE = 0;
const S_ALIVE = 1;
const S_TAKEN = 2;
const M_MARCH = 1;
const M_LOOP = 2;
const M_RUN = 3;
const TAU = Math.PI * 2;

export const BEH_ID: Record<Behaviour, number> = { stand: 0, cheer: 1, dance: 2, film: 3, march: 4, panic: 5, domino: 6 };
const B_FILM = 3;
const B_MARCH = 4;
const B_PANIC = 5;
const B_DOMINO = 6;

// pending reaction kinds
const K_LAUNCH = 1;
const K_RUN_END = 2;
const K_FALL_END = 3;
const K_LIE_END = 4;
const K_UP_END = 5;
const K_DOMINO = 6;
const K_FLEE = 7;
/** A timed reaction starts (C04 film / cheer / the wave): n = clip, a = seconds, b c = face (LOCAL x z, NaN = keep), d = rate. */
const K_REACT = 8;
/** A timed reaction ends: back to the stroke's own clip. */
const K_CALM = 9;

const SRC: RagdollSource[] = ['car', 'blast', 'plane', 'hero', 'domino', 'other'];
export const SRC_CAR = 0;
export const SRC_BLAST = 1;
export const SRC_PLANE = 2;
export const SRC_HERO = 3;
export const SRC_DOMINO = 4;
export const SRC_OTHER = 5;

const TEAMS: readonly [number, number][] = [
  [0xe63946, 0x1f6fd1],
  [0xffc93c, 0x7b2cbf],
  [0xff7a6b, 0x1f9e89],
  [0xf4f2ee, 0x2a2a2e],
];
const UNIFORMS: readonly { top: number; bottom: number; shoes: number }[] = [
  { top: 0xf4f2ee, bottom: 0x2e3f5c, shoes: 0x2a2a2e },
  { top: 0xd9534f, bottom: 0xf4f2ee, shoes: 0xf2f0ea },
  { top: 0x2a9d8f, bottom: 0x2a2a2e, shoes: 0x2a2a2e },
  { top: 0xffe39a, bottom: 0x46628f, shoes: 0xf2f0ea },
  { top: 0xb8a6e8, bottom: 0x3d3f45, shoes: 0xf2f0ea },
];

export interface StrokeRt {
  def: StrokeDef;
  start: number;
  count: number;
  beh: number;
  /** Removed: fading out until goneAt (uNpcTime), then compacted away. */
  gone: boolean;
  goneAt: number;
  /** LOCAL bounds of everything the stroke's people can reach (motion included). */
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z0: number;
  z1: number;
  cx: number;
  cz: number;
  boundsDirty: boolean;
  chunks: number;
  /** Per chunk: centre xyz + radius. */
  cb: Float32Array;
  vis: Uint8Array;
  lod: Uint8Array;
  /** Anticipation: heads turned toward a threat until this time (uNpcTime). */
  lookUntil: number;
}

export interface MemberPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
}

const _P: MemberPose = { x: 0, y: 0, z: 0, yaw: 0 };
const _Q: MemberPose = { x: 0, y: 0, z: 0, yaw: 0 };
const _sphere = new THREE.Sphere();
const _proj = new THREE.Matrix4();
const _frustum = new THREE.Frustum();
const _cam = new THREE.Vector3();

export class PaintedCrowd {
  readonly root = new THREE.Group();
  readonly strokes: StrokeRt[] = [];
  /** Slots in use (0..n-1, stroke ranges in order). */
  n = 0;
  cap = 0;
  /** Members standing / taken over (ragdolls) / gone for good, refreshed on change. */
  standing = 0;
  down = 0;
  rebuilds = 0;
  drawCalls = 0;
  /** Set when anything changed the instance data. */
  private dirty = true;
  private compactPending = false;
  private skin: NpcSkin | null = null;
  private clips: ClipInfo[] = [];
  private meshes: THREE.InstancedMesh[] = [];
  /** Per LOD mesh: iAnimA iAnimB iCol0 iCol1 iExtra iMoveA iMoveB. */
  private attrs: THREE.InstancedBufferAttribute[][] = [];
  private blob: THREE.InstancedMesh | null = null;
  private blobS: THREE.InstancedBufferAttribute | null = null;
  private blobMA: THREE.InstancedBufferAttribute | null = null;
  private blobMB: THREE.InstancedBufferAttribute | null = null;
  // ── per member (SoA) ──
  private uid = new Int32Array(0);
  private st = new Uint8Array(0);
  private sidx = new Int32Array(0); // stroke id
  private bh = new Uint8Array(0);
  private clip = new Uint8Array(0);
  private busy = new Uint8Array(0);
  private chain = new Uint8Array(0);
  private homeY = new Float32Array(0);
  private mat = new Float32Array(0);
  private A = new Float32Array(0);
  private B = new Float32Array(0);
  private C0 = new Float32Array(0);
  private C1 = new Float32Array(0);
  private EX = new Float32Array(0);
  private MA = new Float32Array(0);
  private MB = new Float32Array(0);
  private remap = new Int32Array(0);
  /** LOCAL centre of the people the last cheerAt / wave moved (the cheer sound's position). */
  readonly reactAt = new THREE.Vector3();
  /** Timed reactions (C04 film / cheer / wave): the clip + flags to go back to, the reaction clip, its end (uNpcTime, 0 = none). */
  private rcOrig = new Uint8Array(0);
  private rcFlag = new Float32Array(0);
  private rcCur = new Uint8Array(0);
  private rcUntil = new Float64Array(0);
  private uidSeq = 0;
  // ── pending reactions (dense, swap-remove) ──
  private readonly PQ = 6144;
  private pT = new Float64Array(this.PQ);
  private pS = new Int32Array(this.PQ);
  private pK = new Uint8Array(this.PQ);
  private pN = new Int32Array(this.PQ);
  private pA = new Float32Array(this.PQ);
  private pB = new Float32Array(this.PQ);
  private pC = new Float32Array(this.PQ);
  private pD = new Float32Array(this.PQ);
  private pCount = 0;
  private launchesLeft = 0;
  private me: Appearance | null = null;
  private counts = new Int32Array(3);
  private hitEvT = 0;
  private hitEvN = 0;
  private readonly v3 = new THREE.Vector3();
  /** Scratch for gather() inside this class (callers outside pass their own). */
  private gathered = new Int32Array(4096);

  /** Sound / camera hooks (CrowdBrush wires them). */
  onTopple: ((x: number, y: number, z: number, k: number) => void) | null = null;
  onChainStart: ((x: number, y: number, z: number, stroke: StrokeRt | null) => void) | null = null;
  onKnock: ((x: number, y: number, z: number, speed: number) => void) | null = null;
  /** Many painted people knocked within a second (a car / plane ploughing through a block): once per 8 s. */
  onPlow: ((x: number, y: number, z: number, n: number) => void) | null = null;
  private plowN = 0;
  private plowT = 0;
  private plowCd = 0;

  constructor(private readonly ctx: GameContext) {}

  get mobile(): boolean {
    return this.ctx.quality.isMobile;
  }

  /** Live painted cap (desktop / phone). */
  liveCap(): number {
    return Math.max(10, Math.round(this.mobile ? CB.capPhone : CB.capDesktop));
  }

  get now(): number {
    return this.skin?.uniforms.uNpcTime.value ?? 0;
  }

  init(): void {
    this.skin = acquireNpcSkin(this.ctx.quality.isMobile);
    this.clips = this.skin.baked.clips;
    this.cap = this.liveCap() + Math.max(64, Math.round(CB.strokeMax)) + 128;
    this.alloc(this.cap);
    const geos = [buildMid(), buildFar(), buildStick()];
    const warm: Parameters<typeof warmMaterials>[1] = [];
    geos.forEach((g, li) => {
      const set: THREE.InstancedBufferAttribute[] = [];
      for (const name of ['iAnimA', 'iAnimB', 'iCol0', 'iCol1', 'iExtra', 'iMoveA', 'iMoveB']) {
        const a = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 4), 4);
        a.setUsage(THREE.DynamicDrawUsage);
        g.setAttribute(name, a);
        set.push(a);
      }
      const mat = makePaintedMaterial(this.skin!.uniforms, li > 0);
      const mesh = new THREE.InstancedMesh(g, mat, this.cap);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.visible = false;
      mesh.receiveShadow = li < 2;
      mesh.name = `crowdbrush-${['mid', 'far', 'stick'][li]}`;
      mesh.userData.owner = 'crowdbrush';
      this.meshes.push(mesh);
      this.attrs.push(set);
      this.root.add(mesh);
      warm.push({ material: mat, instanced: true, geometry: g });
    });
    const plane = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    this.blobS = new THREE.InstancedBufferAttribute(new Float32Array(this.cap), 1);
    this.blobMA = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 4), 4);
    this.blobMB = new THREE.InstancedBufferAttribute(new Float32Array(this.cap * 4), 4);
    for (const a of [this.blobS, this.blobMA, this.blobMB]) a.setUsage(THREE.DynamicDrawUsage);
    plane.setAttribute('iShadow', this.blobS);
    plane.setAttribute('iMoveA', this.blobMA);
    plane.setAttribute('iMoveB', this.blobMB);
    const bm = makePaintedBlobMaterial(this.skin.uniforms);
    this.blob = new THREE.InstancedMesh(plane, bm, this.cap);
    this.blob.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.blob.frustumCulled = false;
    this.blob.count = 0;
    this.blob.visible = false;
    this.blob.renderOrder = -1;
    this.blob.name = 'crowdbrush-blobs';
    this.blob.userData.owner = 'crowdbrush';
    this.root.add(this.blob);
    warm.push({ material: bm, instanced: true, geometry: plane });
    this.root.name = 'crowdbrush';
    this.root.userData.noOriginShift = true; // LOCAL data, shifted by shift()
    this.root.userData.owner = 'crowdbrush';
    this.ctx.engine.scene.add(this.root);
    try {
      warmMaterials(this.ctx, warm);
    } catch {
      /* warm-up is best effort */
    }
  }

  private alloc(cap: number): void {
    this.uid = new Int32Array(cap);
    this.st = new Uint8Array(cap);
    this.sidx = new Int32Array(cap);
    this.bh = new Uint8Array(cap);
    this.clip = new Uint8Array(cap);
    this.busy = new Uint8Array(cap);
    this.chain = new Uint8Array(cap);
    this.homeY = new Float32Array(cap);
    this.mat = new Float32Array(cap * 16);
    this.A = new Float32Array(cap * 4);
    this.B = new Float32Array(cap * 4);
    this.C0 = new Float32Array(cap * 4);
    this.C1 = new Float32Array(cap * 4);
    this.EX = new Float32Array(cap * 4);
    this.MA = new Float32Array(cap * 4);
    this.MB = new Float32Array(cap * 4);
    this.remap = new Int32Array(cap);
    this.rcOrig = new Uint8Array(cap);
    this.rcFlag = new Float32Array(cap);
    this.rcCur = new Uint8Array(cap);
    this.rcUntil = new Float64Array(cap);
  }

  // ───────────────────────────── looks ─────────────────────────────
  private playerLook(): Appearance {
    // T8 hook (C02): the player's customised look (the character editor / ?char=)
    const mine = this.ctx.characters?.defaultLook?.('player');
    if (mine) return mine;
    if (!this.me) {
      // TODO(C02): the player's customised look when C02 lands; until then the avatar's rule (NpcSystem.createAvatar)
      const a = randomAppearance(Rng.from(CONFIG.game.seed, 0x504c4159));
      a.top = 0xff7a6b;
      a.bottom = 0x2e3f5c;
      a.shoes = 0xf2f0ea;
      a.scale = 1;
      this.me = a;
    }
    return this.me;
  }

  private lookOf(def: StrokeDef, k: number): Appearance {
    if (def.look === 'me') return this.playerLook();
    const a = randomAppearance(Rng.from(def.seed, k, 0x415050));
    if (def.look === 'teams') {
      const pair = TEAMS[(def.seed >>> 3) % TEAMS.length];
      a.top = pair[k % 2];
      a.acc = pair[k % 2];
      a.flags &= ~(2 ** PART.jacket);
    } else if (def.look === 'uniform') {
      const u = UNIFORMS[(def.seed >>> 5) % UNIFORMS.length];
      a.top = u.top;
      a.bottom = u.bottom;
      a.shoes = u.shoes;
      a.flags &= ~(2 ** PART.jacket);
    }
    return a;
  }

  /** The look of a slot rebuilt from its packed colours (ragdoll hand-over). */
  private appOf(i: number): Appearance {
    const q = i * 4;
    const o = i * 16;
    const sc = Math.sqrt(this.mat[o] * this.mat[o] + this.mat[o + 2] * this.mat[o + 2]) || 1;
    return {
      skin: this.C0[q],
      top: this.C0[q + 1],
      bottom: this.C0[q + 2],
      shoes: this.C0[q + 3],
      hair: this.C1[q],
      acc: this.C1[q + 1],
      inner: this.C1[q + 2],
      flags: this.C1[q + 3],
      shape: this.EX[q + 2],
      scale: sc,
      pace: 1,
      reflex: 0.5,
    };
  }

  // ───────────────────────────── per-member writes ─────────────────────────────
  private writeMat(i: number, x: number, y: number, z: number, yaw: number, sc: number): void {
    const m = this.mat;
    const o = i * 16;
    const c = Math.cos(yaw) * sc;
    const s = Math.sin(yaw) * sc;
    m[o] = c;
    m[o + 1] = 0;
    m[o + 2] = -s;
    m[o + 3] = 0;
    m[o + 4] = 0;
    m[o + 5] = sc;
    m[o + 6] = 0;
    m[o + 7] = 0;
    m[o + 8] = s;
    m[o + 9] = 0;
    m[o + 10] = c;
    m[o + 11] = 0;
    m[o + 12] = x;
    m[o + 13] = y;
    m[o + 14] = z;
    m[o + 15] = 1;
  }

  private scaleOf(i: number): number {
    const o = i * 16;
    return Math.sqrt(this.mat[o] * this.mat[o] + this.mat[o + 2] * this.mat[o + 2]) || 1;
  }

  /** Clip of slot i, starting at frame 0 `at` (uNpcTime) when start, else at a random phase / in step. */
  private setClip(i: number, id: number, rate: number, offset: number): void {
    const info = this.clips[id] ?? this.clips[CLIP.idle];
    const q = i * 4;
    this.clip[i] = id;
    this.A[q] = info.start;
    this.A[q + 1] = info.frames;
    this.A[q + 2] = info.fps * rate;
    this.A[q + 3] = offset;
  }

  private still(i: number): void {
    const q = i * 4;
    this.MA[q] = 0;
    this.MA[q + 1] = 0;
    this.MA[q + 2] = 0;
    this.MA[q + 3] = 0;
    this.MB[q] = 0;
    this.MB[q + 1] = 0;
    this.MB[q + 2] = 0;
    this.MB[q + 3] = 0;
  }

  private clipDur(id: number): number {
    return this.clips[id]?.duration ?? 1;
  }

  /** Where slot i is at time t (the shader's motion maths). */
  evalPos(i: number, t: number, out: MemberPose): MemberPose {
    const m = this.mat;
    const o = i * 16;
    const q = i * 4;
    const sc = Math.sqrt(m[o] * m[o] + m[o + 2] * m[o + 2]) || 1;
    const ax = m[o] / sc;
    const az = m[o + 2] / sc;
    const fx = m[o + 8] / sc;
    const fz = m[o + 10] / sc;
    let x = m[o + 12];
    let y = m[o + 13];
    let z = m[o + 14];
    const base = Math.atan2(fx, fz);
    let yaw = base;
    const mode = this.MA[q];
    if (mode > 0.5) {
      const tt = Math.max(0, t - this.MA[q + 1]);
      if (mode < 1.5) {
        const L = Math.max(0.5, this.MA[q + 2]);
        const u = (tt * this.MA[q + 3]) % (2 * L);
        const s = u < L ? u : 2 * L - u;
        x += fx * s;
        z += fz * s;
        y += this.MB[q] * s;
        if (u >= L) yaw = base + Math.PI;
      } else if (mode < 2.5) {
        const a = this.MA[q + 2];
        const b = this.MA[q + 3];
        const u = this.MB[q] + this.MB[q + 1] * tt;
        const cu = Math.cos(u);
        const su = Math.sin(u);
        const ox = ax * a * cu + fx * b * su;
        const oz = az * a * cu + fz * b * su;
        x += ox;
        z += oz;
        y += this.MB[q + 2] * ox + this.MB[q + 3] * oz;
        const sg = this.MB[q + 1] < 0 ? -1 : 1;
        yaw = base + Math.atan2(-a * su * sg, b * cu * sg);
      } else {
        const s = Math.min(tt * this.MA[q + 3], this.MA[q + 2]);
        x += fx * s;
        z += fz * s;
        y += this.MB[q] * s;
      }
    }
    out.x = x;
    out.y = y;
    out.z = z;
    out.yaw = yaw;
    return out;
  }

  // ───────────────────────────── strokes ─────────────────────────────
  strokeById(id: number): StrokeRt | null {
    for (const s of this.strokes) if (s.def.id === id) return s;
    return null;
  }

  /** People of the live (not fading) strokes that still exist (standing or down). */
  painted(): number {
    let c = 0;
    for (const s of this.strokes) if (!s.gone) for (let i = s.start; i < s.start + s.count; i++) if (this.st[i] !== S_FREE) c++;
    return c;
  }

  /**
   * Add the people of a stroke at `pl` (LOCAL placements). ground(x, z) gives the surface height (null = refuse the
   * spot: water, inside a building). Returns null when nothing could be placed.
   */
  addStroke(def: StrokeDef, pl: Placements, ground: (x: number, z: number) => number | null): StrokeRt | null {
    const count = pl.n;
    if (!count || !this.skin) return null;
    if (this.n + count > this.cap) this.compact(true);
    while (this.n + count > this.cap && this.strokes.length) this.dropOldest();
    if (this.n + count > this.cap) return null;
    const now = this.now;
    const start = this.n;
    const beh = BEH_ID[def.beh] ?? 0;
    const rng = Rng.from(def.seed, 0x42454856);
    const popTotal = Math.min(CB.popMax, count * CB.pop);
    // march / loop frames shared by the stroke
    let marchL = 0;
    let marchYaw = 0;
    if (beh === B_MARCH) {
      // the column's length along its facing (mean facing of the stroke)
      let sx = 0;
      let sz = 0;
      for (let k = 0; k < count; k++) {
        sx += Math.sin(pl.yaw[k]);
        sz += Math.cos(pl.yaw[k]);
      }
      marchYaw = Math.atan2(sx, sz);
      const dx = Math.sin(marchYaw);
      const dz = Math.cos(marchYaw);
      let lo = Infinity;
      let hi = -Infinity;
      for (let k = 0; k < count; k++) {
        const p = pl.x[k] * dx + pl.z[k] * dz;
        if (p < lo) lo = p;
        if (p > hi) hi = p;
      }
      marchL = Math.max(4, hi - lo) + CB.march.extra;
    }
    const loop = beh === B_PANIC || (beh === B_MARCH && def.shape === 'circle');
    // ellipse frame: major axis = the stroke's long side; panic = an ellipse, the parade ring = circles
    const ex = Math.sin(pl.axis);
    const ez = Math.cos(pl.axis);
    const lx = Math.cos(pl.axis); // local +X of a person facing pl.axis
    const lz = -Math.sin(pl.axis);
    const ratio = def.shape === 'circle' ? 1 : Math.max(CB.panic.ratio, Math.min(1, pl.halfShort / Math.max(0.5, pl.halfLong)));
    let gC = 0;
    let gx = 0;
    let gz = 0;
    if (loop) {
      const R = Math.max(3, pl.halfLong);
      const c0 = ground(pl.cx, pl.cz);
      gC = c0 ?? 0;
      const xp = ground(pl.cx + R, pl.cz);
      const xm = ground(pl.cx - R, pl.cz);
      const zp = ground(pl.cx, pl.cz + R);
      const zm = ground(pl.cx, pl.cz - R);
      gx = xp !== null && xm !== null ? (xp - xm) / (2 * R) : 0;
      gz = zp !== null && zm !== null ? (zp - zm) / (2 * R) : 0;
    }
    const stepOff = rng.next() * 4; // march: everyone in step (same phase)
    const marchT0 = now + popTotal + 0.9;
    let placed = 0;
    for (let k = 0; k < count; k++) {
      const x = pl.x[k];
      const z = pl.z[k];
      const y = ground(x, z);
      if (y === null) continue;
      const i = this.n++;
      placed++;
      const app = this.lookOf(def, k);
      const sc = app.scale;
      let yaw = pl.yaw[k];
      if (beh === B_MARCH && def.shape === 'spray') yaw = marchYaw;
      this.uid[i] = ++this.uidSeq;
      this.st[i] = S_ALIVE;
      this.sidx[i] = def.id;
      this.bh[i] = beh;
      this.busy[i] = 0;
      this.chain[i] = 0;
      this.homeY[i] = y;
      this.rcUntil[i] = 0;
      const q = i * 4;
      const pop = now + pl.k[k] * popTotal;
      this.B[q] = pop;
      this.B[q + 1] = 1e9;
      this.B[q + 2] = 0;
      this.B[q + 3] = 0;
      let flags = app.flags;
      // clip by behaviour
      let id: number;
      let rate = 0.9 + rng.next() * 0.2;
      let off = rng.next() * 8;
      switch (beh) {
        case 1:
          id = rng.weighted([CLIP.cheer, CLIP.clap, CLIP.jump, CLIP.wave], [40, 32, 16, 12]);
          break;
        case 2:
          id = rng.weighted([CLIP.dance, CLIP.jump, CLIP.sway], [70, 12, 18]);
          break;
        case B_FILM:
          id = CLIP.phoneFilm;
          flags |= PHONE_BIT;
          break;
        case B_MARCH:
          id = CLIP.march;
          rate = 1;
          off = stepOff;
          break;
        case B_PANIC:
          id = CLIP.flee;
          break;
        case B_DOMINO:
          id = rng.weighted([CLIP.idle, CLIP.armsCrossed], [70, 30]);
          break;
        default:
          id = rng.weighted([CLIP.idle, CLIP.lookAround, CLIP.armsCrossed, CLIP.phone, CLIP.talk], [30, 22, 18, 14, 10]);
          if (id === CLIP.phone) flags |= PHONE_BIT;
      }
      this.C0[q] = app.skin;
      this.C0[q + 1] = app.top;
      this.C0[q + 2] = app.bottom;
      this.C0[q + 3] = app.shoes;
      this.C1[q] = app.hair;
      this.C1[q + 1] = app.acc;
      this.C1[q + 2] = app.inner;
      this.C1[q + 3] = flags;
      this.EX[q] = 0;
      this.EX[q + 1] = 0;
      this.EX[q + 2] = app.shape;
      this.EX[q + 3] = 0;
      this.still(i);
      if (loop) {
        // run around the stroke centre on an ellipse through this person's spot
        const dx = x - pl.cx;
        const dz = z - pl.cz;
        const u = dx * lx + dz * lz; // along local +X
        const v = dx * ex + dz * ez; // along local +Z (major axis)
        let b = Math.sqrt((u / ratio) ** 2 + v * v);
        const minR = beh === B_PANIC ? CB.panic.minR : 1.5;
        b = Math.max(minR, b);
        const a = b * ratio;
        const phi = b > 1e-3 ? Math.atan2(v / b, u / Math.max(1e-3, a)) : rng.next() * TAU;
        const speed = beh === B_PANIC ? CB.panic.min + rng.next() * (CB.panic.max - CB.panic.min) : CB.march.speed;
        const w = speed / Math.max(0.5, (a + b) / 2);
        this.writeMat(i, pl.cx, gC, pl.cz, pl.axis, sc);
        this.MA[q] = M_LOOP;
        this.MA[q + 1] = beh === B_PANIC ? pop : marchT0;
        this.MA[q + 2] = a;
        this.MA[q + 3] = b;
        this.MB[q] = phi;
        this.MB[q + 1] = w;
        this.MB[q + 2] = gx;
        this.MB[q + 3] = gz;
        if (beh === B_PANIC) rate = (0.6 * speed) / (FLEE_STRIDE * sc);
      } else if (beh === B_MARCH) {
        const fx = Math.sin(yaw);
        const fz = Math.cos(yaw);
        const ye = ground(x + fx * marchL, z + fz * marchL);
        this.writeMat(i, x, y, z, yaw, sc);
        this.MA[q] = M_MARCH;
        this.MA[q + 1] = marchT0;
        this.MA[q + 2] = marchL;
        this.MA[q + 3] = CB.march.speed;
        this.MB[q] = ye !== null ? (ye - y) / marchL : 0;
      } else {
        this.writeMat(i, x, y, z, yaw, sc);
      }
      this.setClip(i, id, rate, off);
    }
    if (!placed) {
      this.n = start;
      return null;
    }
    const chunks = Math.ceil(placed / CH);
    const s: StrokeRt = {
      def,
      start,
      count: placed,
      beh,
      gone: false,
      goneAt: 0,
      x0: 0,
      x1: 0,
      y0: 0,
      y1: 0,
      z0: 0,
      z1: 0,
      cx: pl.cx,
      cz: pl.cz,
      boundsDirty: true,
      chunks,
      cb: new Float32Array(chunks * 4),
      vis: new Uint8Array(chunks),
      lod: new Uint8Array(chunks),
      lookUntil: 0,
    };
    this.strokes.push(s);
    this.refreshBounds(s);
    this.dirty = true;
    this.recount();
    return s;
  }

  /** Fade a stroke out (dithered, 0.6 s) or drop it now. */
  removeStroke(s: StrokeRt, fade: boolean): void {
    if (s.gone) {
      if (!fade) s.goneAt = 0;
      this.compactPending = true;
      return;
    }
    s.gone = true;
    const now = this.now;
    s.goneAt = fade ? now + 0.65 : 0;
    if (fade) for (let i = s.start; i < s.start + s.count; i++) this.B[i * 4 + 1] = now;
    this.compactPending = true;
    this.dirty = true;
    this.recount();
  }

  private dropOldest(): void {
    const s = this.strokes[0];
    if (!s) return;
    s.gone = true;
    s.goneAt = 0;
    this.compact(true);
  }

  /** Free the slots of gone strokes whose fade ended (all of them when force). */
  private compact(force: boolean): void {
    const now = this.now;
    let any = false;
    for (const s of this.strokes) if (s.gone && (force || now >= s.goneAt)) any = true;
    if (!any) return;
    const remap = this.remap;
    remap.fill(-1, 0, this.n);
    let write = 0;
    for (let k = 0; k < this.strokes.length; k++) {
      const s = this.strokes[k];
      if (s.gone && (force || now >= s.goneAt)) {
        this.strokes.splice(k, 1);
        k--;
        continue;
      }
      if (s.start !== write) this.moveRange(s.start, write, s.count);
      for (let j = 0; j < s.count; j++) remap[s.start + j] = write + j;
      s.start = write;
      write += s.count;
    }
    this.n = write;
    // pending reactions follow their slots (dropped with their stroke)
    for (let e = this.pCount - 1; e >= 0; e--) {
      const r = this.pS[e] >= 0 && this.pS[e] < remap.length ? remap[this.pS[e]] : -1;
      if (r < 0) this.removePending(e);
      else this.pS[e] = r;
    }
    this.compactPending = this.strokes.some((s) => s.gone);
    this.dirty = true;
    this.recount();
  }

  private moveRange(from: number, to: number, count: number): void {
    const e = from + count;
    this.uid.copyWithin(to, from, e);
    this.st.copyWithin(to, from, e);
    this.sidx.copyWithin(to, from, e);
    this.bh.copyWithin(to, from, e);
    this.clip.copyWithin(to, from, e);
    this.busy.copyWithin(to, from, e);
    this.chain.copyWithin(to, from, e);
    this.homeY.copyWithin(to, from, e);
    this.rcOrig.copyWithin(to, from, e);
    this.rcFlag.copyWithin(to, from, e);
    this.rcCur.copyWithin(to, from, e);
    this.rcUntil.copyWithin(to, from, e);
    this.mat.copyWithin(to * 16, from * 16, e * 16);
    for (const a of [this.A, this.B, this.C0, this.C1, this.EX, this.MA, this.MB]) a.copyWithin(to * 4, from * 4, e * 4);
  }

  clearAll(fade: boolean): void {
    for (const s of this.strokes) this.removeStroke(s, fade);
    if (!fade) this.compact(true);
  }

  private recount(): void {
    let up = 0;
    let down = 0;
    for (const s of this.strokes) {
      if (s.gone) continue;
      for (let i = s.start; i < s.start + s.count; i++) {
        if (this.st[i] === S_ALIVE) up++;
        else if (this.st[i] === S_TAKEN) down++;
      }
    }
    this.standing = up;
    this.down = down;
  }

  /** LOCAL bounds of each chunk and of the stroke, motion included. */
  private refreshBounds(s: StrokeRt): void {
    s.boundsDirty = false;
    let X0 = Infinity;
    let X1 = -Infinity;
    let Y0 = Infinity;
    let Y1 = -Infinity;
    let Z0 = Infinity;
    let Z1 = -Infinity;
    for (let c = 0; c < s.chunks; c++) {
      let x0 = Infinity;
      let x1 = -Infinity;
      let y0 = Infinity;
      let y1 = -Infinity;
      let z0 = Infinity;
      let z1 = -Infinity;
      const a = s.start + c * CH;
      const b = Math.min(s.start + s.count, a + CH);
      for (let i = a; i < b; i++) {
        const o = i * 16;
        const q = i * 4;
        const px = this.mat[o + 12];
        const py = this.mat[o + 13];
        const pz = this.mat[o + 14];
        let r = 0.5;
        let ex = 0;
        let ez = 0;
        const mode = this.MA[q];
        if (mode === M_LOOP) r = Math.max(this.MA[q + 2], this.MA[q + 3]) + 0.5;
        else if (mode === M_MARCH || mode === M_RUN) {
          const sc = this.scaleOf(i);
          ex = (this.mat[o + 8] / sc) * this.MA[q + 2];
          ez = (this.mat[o + 10] / sc) * this.MA[q + 2];
        }
        const lo = Math.min(0, ex);
        const hi = Math.max(0, ex);
        const lo2 = Math.min(0, ez);
        const hi2 = Math.max(0, ez);
        if (px + lo - r < x0) x0 = px + lo - r;
        if (px + hi + r > x1) x1 = px + hi + r;
        if (pz + lo2 - r < z0) z0 = pz + lo2 - r;
        if (pz + hi2 + r > z1) z1 = pz + hi2 + r;
        const yr = mode === M_LOOP ? Math.abs(this.MB[q + 2]) * r + Math.abs(this.MB[q + 3]) * r : mode ? Math.abs(this.MB[q] * this.MA[q + 2]) : 0;
        if (py - yr < y0) y0 = py - yr;
        if (py + yr + 1.9 > y1) y1 = py + yr + 1.9;
      }
      if (x0 > x1) {
        x0 = x1 = s.cx;
        z0 = z1 = s.cz;
        y0 = y1 = 0;
      }
      const o4 = c * 4;
      s.cb[o4] = (x0 + x1) / 2;
      s.cb[o4 + 1] = (y0 + y1) / 2;
      s.cb[o4 + 2] = (z0 + z1) / 2;
      s.cb[o4 + 3] = Math.sqrt((x1 - x0) ** 2 + (y1 - y0) ** 2 + (z1 - z0) ** 2) / 2 + 0.5;
      X0 = Math.min(X0, x0);
      X1 = Math.max(X1, x1);
      Y0 = Math.min(Y0, y0);
      Y1 = Math.max(Y1, y1);
      Z0 = Math.min(Z0, z0);
      Z1 = Math.max(Z1, z1);
    }
    s.x0 = X0;
    s.x1 = X1;
    s.y0 = Y0;
    s.y1 = Y1;
    s.z0 = Z0;
    s.z1 = Z1;
  }

  // ───────────────────────────── per frame ─────────────────────────────
  update(): void {
    if (!this.skin) return;
    const now = this.now;
    if (this.compactPending) this.compact(false);
    this.launchesLeft = Math.max(1, Math.round(CB.blast.perFrame));
    if (this.pCount) this.processPending(now);
    if (!this.strokes.length && !this.dirty) return; // nothing painted: no per-frame work
    for (const s of this.strokes) {
      if (s.boundsDirty) this.refreshBounds(s);
      if (s.lookUntil > 0 && now > s.lookUntil) {
        s.lookUntil = 0;
        for (let i = s.start; i < s.start + s.count; i++) {
          this.EX[i * 4] = 0;
          this.EX[i * 4 + 1] = 0;
        }
        this.dirty = true;
      }
    }
    // chunk visibility + LOD (a few dozen sphere tests)
    const cam = this.ctx.engine.camera;
    cam.updateMatrixWorld();
    _cam.setFromMatrixPosition(cam.matrixWorld);
    _proj.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_proj);
    const k = this.mobile ? 0.7 : 1;
    const lv = this.ctx.quality.level;
    const mid = (CB.midDist[lv] ?? 12) * (this.mobile ? 0.5 : 1);
    let midLeft = (CB.midCap[lv] ?? 64) * (this.mobile ? 0.5 : 1);
    const far = (CB.farDist[lv] ?? 110) * k;
    const cull = CB.cullDist * k;
    for (const s of this.strokes) {
      for (let c = 0; c < s.chunks; c++) {
        const o4 = c * 4;
        const r = s.cb[o4 + 3];
        _sphere.center.set(s.cb[o4], s.cb[o4 + 1], s.cb[o4 + 2]);
        _sphere.radius = r;
        const d = _sphere.center.distanceTo(_cam) - r;
        let lod = d < far ? 1 : d < cull ? 2 : 3;
        if (d < mid) {
          // the 1780-triangle mesh only for the nearest few dozen people
          const n = Math.min(CH, s.count - c * CH);
          if (n <= midLeft) {
            midLeft -= n;
            lod = 0;
          }
        }
        const vis = lod < 3 && _frustum.intersectsSphere(_sphere) ? 1 : 0;
        if (vis !== s.vis[c] || (vis && lod !== s.lod[c])) {
          s.vis[c] = vis;
          s.lod[c] = lod;
          this.dirty = true;
        }
      }
    }
    if (this.dirty) this.rebuild();
  }

  private rebuild(): void {
    this.dirty = false;
    this.rebuilds++;
    const counts = this.counts;
    counts[0] = counts[1] = counts[2] = 0;
    let nb = 0;
    const blob = this.blob;
    const bm = blob ? (blob.instanceMatrix.array as Float32Array) : null;
    const bs = this.blobS ? (this.blobS.array as Float32Array) : null;
    const bma = this.blobMA ? (this.blobMA.array as Float32Array) : null;
    const bmb = this.blobMB ? (this.blobMB.array as Float32Array) : null;
    const shadowD = CB.shadowDist * (this.mobile ? 0.6 : 1);
    const cap = this.cap;
    for (const s of this.strokes) {
      for (let c = 0; c < s.chunks; c++) {
        if (!s.vis[c]) continue;
        const L = s.lod[c];
        const mesh = this.meshes[L];
        const at = this.attrs[L];
        const m = mesh.instanceMatrix.array as Float32Array;
        const aA = at[0].array as Float32Array;
        const aB = at[1].array as Float32Array;
        const c0 = at[2].array as Float32Array;
        const c1 = at[3].array as Float32Array;
        const ex = at[4].array as Float32Array;
        const ma = at[5].array as Float32Array;
        const mb = at[6].array as Float32Array;
        const o4 = c * 4;
        const near = L < 2 && _cam.distanceTo(_sphere.center.set(s.cb[o4], s.cb[o4 + 1], s.cb[o4 + 2])) - s.cb[o4 + 3] < shadowD;
        const a = s.start + c * CH;
        const b = Math.min(s.start + s.count, a + CH);
        for (let i = a; i < b; i++) {
          if (this.st[i] !== S_ALIVE) continue;
          const k = counts[L];
          if (k >= cap) break;
          counts[L]++;
          const so = i * 16;
          const d16 = k * 16;
          for (let j = 0; j < 16; j++) m[d16 + j] = this.mat[so + j];
          const sq = i * 4;
          const dq = k * 4;
          for (let j = 0; j < 4; j++) {
            aA[dq + j] = this.A[sq + j];
            aB[dq + j] = this.B[sq + j];
            c0[dq + j] = this.C0[sq + j];
            c1[dq + j] = this.C1[sq + j];
            ex[dq + j] = this.EX[sq + j];
            ma[dq + j] = this.MA[sq + j];
            mb[dq + j] = this.MB[sq + j];
          }
          if (near && bm && bs && bma && bmb && nb < cap) {
            const bo = nb * 16;
            // the person's frame, scaled to the blob (0.72 wide, 0.78 long, relative to the person's scale)
            bm[bo] = this.mat[so] * 0.72;
            bm[bo + 1] = 0;
            bm[bo + 2] = this.mat[so + 2] * 0.72;
            bm[bo + 3] = 0;
            bm[bo + 4] = 0;
            bm[bo + 5] = 1;
            bm[bo + 6] = 0;
            bm[bo + 7] = 0;
            bm[bo + 8] = this.mat[so + 8] * 0.78;
            bm[bo + 9] = 0;
            bm[bo + 10] = this.mat[so + 10] * 0.78;
            bm[bo + 11] = 0;
            bm[bo + 12] = this.mat[so + 12];
            bm[bo + 13] = this.mat[so + 13] + 0.03;
            bm[bo + 14] = this.mat[so + 14];
            bm[bo + 15] = 1;
            // fade with the person (spawn pop / fade-out): the blob shows once they are in, gone when they go
            bs[nb] = this.B[sq + 1] < 1e8 ? 0 : 1;
            const nq = nb * 4;
            for (let j = 0; j < 4; j++) {
              bma[nq + j] = this.MA[sq + j];
              bmb[nq + j] = this.MB[sq + j];
            }
            nb++;
          }
        }
      }
    }
    let draws = 0;
    for (let L = 0; L < 3; L++) {
      const mesh = this.meshes[L];
      if (!mesh) continue;
      mesh.count = counts[L];
      mesh.visible = counts[L] > 0;
      if (counts[L] > 0) {
        draws++;
        setUpdateRange(mesh.instanceMatrix, counts[L] * 16);
        for (const a of this.attrs[L]) setUpdateRange(a, counts[L] * 4);
      }
    }
    if (blob && this.blobS && this.blobMA && this.blobMB) {
      blob.count = nb;
      blob.visible = nb > 0;
      if (nb > 0) {
        draws++;
        setUpdateRange(blob.instanceMatrix, nb * 16);
        setUpdateRange(this.blobS, nb);
        setUpdateRange(this.blobMA, nb * 4);
        setUpdateRange(this.blobMB, nb * 4);
      }
    }
    this.drawCalls = draws;
  }

  markDirty(): void {
    this.dirty = true;
  }

  // ───────────────────────────── queries for hits ─────────────────────────────
  /** Calls fn(slot) for every standing member of strokes whose bounds come within r of (x, z) (LOCAL). */
  forNear(x: number, z: number, r: number, fn: (i: number) => void): void {
    for (const s of this.strokes) {
      if (s.gone) continue;
      if (x < s.x0 - r || x > s.x1 + r || z < s.z0 - r || z > s.z1 + r) continue;
      for (let c = 0; c < s.chunks; c++) {
        const o4 = c * 4;
        const rr = s.cb[o4 + 3] + r;
        if ((s.cb[o4] - x) ** 2 + (s.cb[o4 + 2] - z) ** 2 > rr * rr) continue;
        const a = s.start + c * CH;
        const b = Math.min(s.start + s.count, a + CH);
        for (let i = a; i < b; i++) if (this.st[i] === S_ALIVE) fn(i);
      }
    }
  }

  /**
   * Standing members of the chunks within r of (x, z) (LOCAL) → out (slots); returns the count. Allocation-free (hot
   * paths: the car sweep, the hero's target search).
   */
  gather(x: number, z: number, r: number, out: Int32Array): number {
    let n = 0;
    const max = out.length;
    for (const s of this.strokes) {
      if (s.gone) continue;
      if (x < s.x0 - r || x > s.x1 + r || z < s.z0 - r || z > s.z1 + r) continue;
      for (let c = 0; c < s.chunks; c++) {
        const o4 = c * 4;
        const rr = s.cb[o4 + 3] + r;
        if ((s.cb[o4] - x) ** 2 + (s.cb[o4 + 2] - z) ** 2 > rr * rr) continue;
        const a = s.start + c * CH;
        const b = Math.min(s.start + s.count, a + CH);
        for (let i = a; i < b && n < max; i++) if (this.st[i] === S_ALIVE) out[n++] = i;
      }
    }
    return n;
  }

  isStanding(i: number): boolean {
    return i >= 0 && i < this.n && this.st[i] === S_ALIVE;
  }

  isMoving(i: number): boolean {
    return this.MA[i * 4] > 0.5;
  }

  behOf(i: number): number {
    return this.bh[i];
  }

  /** Nearest standing member to (x, y, z) within r (LOCAL): slot or -1; its feet → out. */
  nearest(x: number, y: number, z: number, r: number, dirX: number, dirZ: number, cosMin: number, out: MemberPose): number {
    let best = -1;
    let bd = r * r;
    const t = this.now;
    const g = this.gathered;
    const cnt = this.gather(x, z, r, g);
    for (let k = 0; k < cnt; k++) {
      const i = g[k];
      this.evalPos(i, t, _Q);
      const dx = _Q.x - x;
      const dz = _Q.z - z;
      const d2 = dx * dx + dz * dz;
      if (d2 > bd || Math.abs(_Q.y + 0.9 - y) > 3) continue;
      if (cosMin > -1) {
        const l = Math.sqrt(d2) || 1;
        if ((dx * dirX + dz * dirZ) / l < cosMin) continue;
      }
      bd = d2;
      best = i;
      out.x = _Q.x;
      out.y = _Q.y;
      out.z = _Q.z;
      out.yaw = _Q.yaw;
    }
    return best;
  }

  // ───────────────────────────── reactions ─────────────────────────────
  private pend(kind: number, at: number, slot: number, n: number, a: number, b: number, c: number, d: number): void {
    if (this.pCount >= this.PQ) return;
    const e = this.pCount++;
    this.pT[e] = at;
    this.pK[e] = kind;
    this.pS[e] = slot;
    this.pN[e] = n;
    this.pA[e] = a;
    this.pB[e] = b;
    this.pC[e] = c;
    this.pD[e] = d;
  }

  private removePending(e: number): void {
    const l = --this.pCount;
    if (e === l) return;
    this.pT[e] = this.pT[l];
    this.pK[e] = this.pK[l];
    this.pS[e] = this.pS[l];
    this.pN[e] = this.pN[l];
    this.pA[e] = this.pA[l];
    this.pB[e] = this.pB[l];
    this.pC[e] = this.pC[l];
    this.pD[e] = this.pD[l];
  }

  private processPending(now: number): void {
    for (let e = this.pCount - 1; e >= 0; e--) {
      if (this.pT[e] > now) continue;
      const kind = this.pK[e];
      if ((kind === K_LAUNCH || kind === K_DOMINO) && this.launchesLeft <= 0) continue;
      const i = this.pS[e];
      const n = this.pN[e];
      const a = this.pA[e];
      const b = this.pB[e];
      const c = this.pC[e];
      const d = this.pD[e];
      this.removePending(e);
      if (i < 0 || i >= this.n) continue;
      switch (kind) {
        case K_LAUNCH:
          this.launchesLeft--;
          this.take(i, a, b, c, n, d);
          break;
        case K_DOMINO:
          this.launchesLeft--;
          this.topple(i, n, a, now);
          break;
        case K_FLEE:
          this.unreserve(i);
          this.flee(i, a, b, c, d);
          break;
        case K_RUN_END:
          this.runEnd(i, a, b);
          break;
        case K_FALL_END:
          this.fallEnd(i, n, now);
          break;
        case K_LIE_END:
          this.lieEnd(i, n, now);
          break;
        case K_UP_END:
          this.upEnd(i);
          break;
        case K_REACT:
          this.react(i, n, a, b, c, d);
          break;
        case K_CALM:
          this.calm(i, now);
          break;
      }
    }
  }

  /**
   * A hit: slot i is knocked with velocity (vx, vy, vz) m/s. C03 ragdoll when it is near the camera and C03 has room,
   * else a canned fall (clip) + lie + get up. Domino members start their chain.
   */
  take(i: number, vx: number, vy: number, vz: number, src: number, soot = 0): boolean {
    if (!this.isStanding(i)) return false;
    this.unreserve(i);
    const now = this.now;
    const p = this.evalPos(i, now, _P);
    const q = i * 4;
    if (soot > 0) this.EX[q + 3] = Math.max(this.EX[q + 3], Math.min(1, soot));
    // domino: the first push starts the chain along the row (toward where it was pushed)
    if (this.bh[i] === B_DOMINO && src !== SRC_DOMINO && !this.chain[i]) {
      const fx = Math.sin(p.yaw);
      const fz = Math.cos(p.yaw);
      const dir = vx * fx + vz * fz >= 0 ? 1 : -1;
      this.chain[i] = 1;
      this.queueTopple(i, dir, 1, now);
      this.onChainStart?.(p.x, p.y, p.z, this.strokeOf(i));
    }
    const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
    this.onKnock?.(p.x, p.y, p.z, sp);
    if (src !== SRC_DOMINO && src !== SRC_BLAST) {
      const tr = performance.now();
      if (tr - this.plowT > 1000) {
        this.plowT = tr;
        this.plowN = 0;
      }
      if (++this.plowN === 12 && tr > this.plowCd) {
        this.plowCd = tr + 8000;
        this.onPlow?.(p.x, p.y, p.z, this.plowN);
      }
    }
    const rag = this.ctx.ragdolls;
    const camD = this.ctx.engine.camera.position.distanceTo(this.v3.set(p.x, p.y, p.z));
    let id = -1;
    if (rag && camD < CB.ragdollDist && rag.stats.active < rag.stats.cap - 2) {
      const clip = this.clip[i];
      const info = this.clips[clip];
      const t = info ? (((now + this.A[q + 3]) * (this.A[q + 2] / Math.max(1e-3, info.fps))) % info.duration + info.duration) % info.duration : 0;
      const uid = this.uid[i];
      const fx = Math.sin(p.yaw);
      const fz = Math.cos(p.yaw);
      // taken BEFORE the launch: a hit re-entering during it skips this person; a synchronous hand-back
      // (C03 out of room → onReturn at once) puts it back to standing, which the check below keeps
      this.st[i] = S_TAKEN;
      this.busy[i] = 0;
      try {
        id = rag.launch({
          look: this.appOf(i),
          from: { x: p.x, y: p.y, z: p.z, yaw: p.yaw, clip, t },
          velocity: { x: vx, y: vy, z: vz },
          spin: src === SRC_DOMINO ? { x: fz * 2.2, y: 0, z: -fx * 2.2 } : undefined,
          hit: src === SRC_DOMINO ? { point: { x: p.x - (vx / (sp || 1)) * 0.12, y: p.y + 1.45 * this.scaleOf(i), z: p.z - (vz / (sp || 1)) * 0.12 } } : undefined,
          owner: {
            kind: 'none',
            lieTime: CB.lie * (0.8 + Math.random() * 0.5),
            onReturn: (r) => this.returned(uid, r),
            onLost: () => this.lost(uid),
          },
          source: SRC[src] ?? 'other',
          soot: this.EX[q + 3],
          conscious: src !== SRC_DOMINO,
        });
      } catch {
        id = -1;
      }
      if (id < 0 && this.st[i] === S_TAKEN) this.st[i] = S_ALIVE;
    }
    if (id >= 0) {
      this.dirty = true;
      this.recount();
      return true;
    }
    if (this.st[i] !== S_ALIVE) return false;
    // canned fall: stay a static instance, fall the way it was pushed, lie, get up
    const hs = Math.sqrt(vx * vx + vz * vz);
    const fwd = hs > 0.1 ? Math.atan2(vx, vz) : p.yaw;
    const front = src === SRC_DOMINO || ((hs > 0.1 ? Math.cos(fwd - p.yaw) : 1) > 0.3 && src !== SRC_BLAST);
    const yaw = front ? fwd : fwd + Math.PI;
    this.writeMat(i, p.x, p.y, p.z, yaw, this.scaleOf(i));
    this.still(i);
    this.setClip(i, front ? CLIP.dive : CLIP.fallBack, 1, -now);
    this.busy[i] = 1;
    this.pend(K_FALL_END, now + this.clipDur(front ? CLIP.dive : CLIP.fallBack) - 0.04, i, front ? 1 : 0, 0, 0, 0, 0);
    this.dirty = true;
    this.markBounds(i);
    return true;
  }

  private markBounds(i: number): void {
    const id = this.sidx[i];
    for (const s of this.strokes) if (s.def.id === id) {
      s.boundsDirty = true;
      return;
    }
  }

  private findUid(uid: number): number {
    for (let i = 0; i < this.n; i++) if (this.uid[i] === uid) return i;
    return -1;
  }

  /** C03 handed the body back (lying, or standing after R): the member gets up there and stays. */
  private returned(uid: number, r: RagdollReturn): void {
    const i = this.findUid(uid);
    if (i < 0 || this.st[i] !== S_TAKEN) return;
    const now = this.now;
    this.st[i] = S_ALIVE;
    this.still(i);
    this.EX[i * 4 + 3] = Math.max(this.EX[i * 4 + 3], r.soot);
    this.B[i * 4] = now - 10;
    this.writeMat(i, r.x, r.y, r.z, r.yaw, this.scaleOf(i));
    if (r.standing) this.upEnd(i);
    else {
      const id = r.front ? CLIP.getUpFront : CLIP.getUpBack;
      this.setClip(i, id, 1, -now);
      this.busy[i] = 1;
      this.pend(K_UP_END, now + this.clipDur(id) - 0.04, i, 0, 0, 0, 0, 0);
    }
    this.dirty = true;
    this.markBounds(i);
    this.recount();
  }

  private lost(uid: number): void {
    const i = this.findUid(uid);
    if (i < 0 || this.st[i] !== S_TAKEN) return;
    this.st[i] = S_FREE;
    this.recount();
  }

  private fallEnd(i: number, front: number, now: number): void {
    if (this.st[i] !== S_ALIVE) return;
    this.setClip(i, front ? CLIP.lieFront : CLIP.lieBack, 1, -now);
    this.pend(K_LIE_END, now + CB.lie * (0.8 + Math.random() * 0.5), i, front, 0, 0, 0, 0);
    this.dirty = true;
  }

  private lieEnd(i: number, front: number, now: number): void {
    if (this.st[i] !== S_ALIVE) return;
    const id = front ? CLIP.getUpFront : CLIP.getUpBack;
    this.setClip(i, id, 1, -now);
    this.pend(K_UP_END, now + this.clipDur(id) - 0.04, i, 0, 0, 0, 0, 0);
    this.dirty = true;
  }

  /** Back on their feet: a dazed look around (marchers and runners stay where they got up). */
  private upEnd(i: number): void {
    if (this.st[i] !== S_ALIVE) return;
    this.busy[i] = 0;
    const b = this.bh[i];
    const r = Math.random();
    const id = b === B_FILM || r < 0.35 ? CLIP.phoneFilm : r < 0.7 ? CLIP.lookAround : CLIP.armsCrossed;
    if (id === CLIP.phoneFilm) this.C1[i * 4 + 3] = this.C1[i * 4 + 3] | 0 | PHONE_BIT;
    if (b === B_MARCH || b === B_PANIC || b === B_DOMINO) this.bh[i] = 0;
    this.setClip(i, id, 0.9 + Math.random() * 0.2, Math.random() * 8);
    this.dirty = true;
  }

  /** Run away along (dx, dz) at speed for dist m, then turn to film (tx, tz) (LOCAL). */
  run(i: number, dx: number, dz: number, speed: number, dist: number, tx: number, tz: number): boolean {
    if (!this.isStanding(i) || this.busy[i]) return false;
    const now = this.now;
    const p = this.evalPos(i, now, _P);
    const l = Math.sqrt(dx * dx + dz * dz) || 1;
    const yaw = Math.atan2(dx / l, dz / l);
    const sc = this.scaleOf(i);
    this.writeMat(i, p.x, p.y, p.z, yaw, sc);
    const q = i * 4;
    this.still(i);
    this.MA[q] = M_RUN;
    this.MA[q + 1] = now;
    this.MA[q + 2] = dist;
    this.MA[q + 3] = speed;
    const ye = this.ctx.world.groundHeightAt(p.x + (dx / l) * dist, p.z + (dz / l) * dist);
    this.MB[q] = Number.isFinite(ye) && Math.abs(ye - p.y) < dist ? (ye - p.y) / dist : 0;
    this.setClip(i, CLIP.flee, (0.6 * speed) / (FLEE_STRIDE * sc), Math.random() * 4);
    this.busy[i] = 1;
    this.pend(K_RUN_END, now + dist / speed, i, 0, tx, tz, 0, 0);
    this.dirty = true;
    this.markBounds(i);
    return true;
  }

  private runEnd(i: number, tx: number, tz: number): void {
    if (this.st[i] !== S_ALIVE) return;
    const p = this.evalPos(i, this.now, _P);
    this.writeMat(i, p.x, p.y, p.z, Math.atan2(tx - p.x, tz - p.z), this.scaleOf(i));
    this.still(i);
    this.busy[i] = 0;
    if (this.bh[i] === B_MARCH || this.bh[i] === B_PANIC) this.bh[i] = 0;
    const r = Math.random();
    const id = r < 0.6 ? CLIP.phoneFilm : r < 0.8 ? CLIP.cower : CLIP.lookAround;
    if (id === CLIP.phoneFilm) this.C1[i * 4 + 3] = this.C1[i * 4 + 3] | 0 | PHONE_BIT;
    this.setClip(i, id, 0.9 + Math.random() * 0.2, Math.random() * 6);
    this.dirty = true;
    this.markBounds(i);
  }

  /** Flee from a point (LOCAL): run straight away, then film it. */
  private flee(i: number, fx: number, fz: number, speed: number, dist: number): void {
    if (!this.isStanding(i) || this.busy[i]) return;
    const p = this.evalPos(i, this.now, _P);
    let dx = p.x - fx;
    let dz = p.z - fz;
    const l = Math.sqrt(dx * dx + dz * dz);
    if (l < 0.01) {
      dx = Math.sin(p.yaw);
      dz = Math.cos(p.yaw);
    } else {
      // a little sideways scatter so a crowd doesn't run in perfect rays
      const a = (Math.random() - 0.5) * 0.7;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const x = (dx / l) * c + (dz / l) * s;
      const z = -(dx / l) * s + (dz / l) * c;
      dx = x;
      dz = z;
    }
    this.run(i, dx, dz, speed, dist, fx, fz);
  }

  /**
   * A blast at (x, y, z) LOCAL: people inside `knock` fly (staggered by the shock front), the rest within `flee` run
   * from it and turn to film. arrive(d) = seconds until the front reaches d m.
   */
  blast(x: number, y: number, z: number, radius: number, knock: number, flee: number, speed: number, arrive: (d: number) => number, sooty: boolean): number {
    const now = this.now;
    let n = 0;
    const sootR = sooty ? radius * 1.5 : 0;
    this.forNear(x, z, flee, (i) => {
      if (this.busy[i] === 2) return;
      const lying = this.busy[i] === 1 && this.MA[i * 4] !== M_RUN;
      const p = this.evalPos(i, now, _P);
      if (Math.abs(p.y - y) > Math.max(30, radius * 2)) return;
      const dx = p.x - x;
      const dz = p.z - z;
      const d = Math.sqrt(dx * dx + dz * dz) || 0.01;
      const ux = dx / d;
      const uz = dz / d;
      const soot = d < sootR ? Math.min(1, 1.15 - d / sootR) : 0;
      if (d < knock) {
        const f = d < radius ? Math.pow(Math.max(0, 1 - d / radius), 0.7) : 0.25 * (1 - (d - radius) / Math.max(1, knock - radius));
        const sp = speed * Math.max(0.15, f) + 2.5;
        this.busy[i] = 2;
        this.pend(K_LAUNCH, now + arrive(d) + Math.random() * 0.03, i, SRC_BLAST, ux * sp, sp * (0.4 + Math.random() * 0.25) + 2, uz * sp, soot);
        n++;
      } else if (d < flee && !lying) {
        this.busy[i] = 2;
        this.pend(K_FLEE, now + 0.12 + d / 60 + Math.random() * 0.3, i, 0, x, z, 4.4 + Math.random() * 1.6, 8 + Math.random() * 10);
        if (soot > 0) this.EX[i * 4 + 3] = Math.max(this.EX[i * 4 + 3], soot);
        n++;
      }
    });
    return n;
  }

  // ───────────────────────────── C04 reactions (film / cheer / panic wave / stadium wave) ─────────────────────────────
  /**
   * Slot i plays `clip` for `dur` s (facing (fx, fz) LOCAL when finite), then goes back to its stroke's own clip.
   * Only calm standing people (not marching / looping / running / down). Returns true when it took.
   */
  private react(i: number, clip: number, dur: number, fx: number, fz: number, rate: number): boolean {
    if (!this.isStanding(i) || this.busy[i] || this.isMoving(i)) return false;
    const now = this.now;
    const q = i * 4;
    if (this.rcUntil[i] === 0) {
      this.rcOrig[i] = this.clip[i];
      this.rcFlag[i] = this.C1[q + 3];
    }
    if (Number.isFinite(fx) && Number.isFinite(fz)) {
      const p = this.evalPos(i, now, _P);
      const dx = fx - p.x;
      const dz = fz - p.z;
      if (dx * dx + dz * dz > 0.25) this.writeMat(i, p.x, p.y, p.z, Math.atan2(dx, dz), this.scaleOf(i));
    }
    const base = this.rcFlag[i] | 0;
    this.C1[q + 3] = clip === CLIP.phoneFilm ? base | PHONE_BIT : base & ~PHONE_BIT;
    // the wave / cheers start at frame 0 (arms go up on cue); filming starts anywhere in its loop
    this.setClip(i, clip, rate > 0 ? rate : 1, clip === CLIP.phoneFilm ? Math.random() * 6 : -now);
    this.rcCur[i] = clip;
    const end = now + Math.max(0.3, dur);
    if (end > this.rcUntil[i]) {
      this.rcUntil[i] = end;
      this.pend(K_CALM, end, i, 0, 0, 0, 0, 0);
    }
    this.dirty = true;
    return true;
  }

  /** A reaction's end: back to the stroke's clip unless something else (a hit, a run, a newer reaction) took over. */
  private calm(i: number, now: number): void {
    const until = this.rcUntil[i];
    if (until === 0 || now < until - 0.02) return;
    this.rcUntil[i] = 0;
    if (!this.isStanding(i) || this.busy[i] || this.clip[i] !== this.rcCur[i]) return;
    this.setClip(i, this.rcOrig[i], 0.9 + Math.random() * 0.2, Math.random() * 8);
    this.C1[i * 4 + 3] = this.rcFlag[i];
    this.dirty = true;
  }

  /** Can slot i take a timed reaction now (calm, standing still, nothing queued)? */
  private calmNow(i: number): boolean {
    return this.busy[i] === 0 && !this.isMoving(i);
  }

  /**
   * C04 `npcs.film`: share of the calm painted people near..far m from (x, y, z) LOCAL turn and film it for
   * durMin–durMax s, each when the sound reaches them. Returns how many.
   */
  filmAt(x: number, y: number, z: number, near: number, far: number, share: number, durMin: number, durMax: number): number {
    const now = this.now;
    let n = 0;
    this.forNear(x, z, far, (i) => {
      if (!this.calmNow(i) || Math.random() > share) return;
      const p = this.evalPos(i, now, _P);
      if (Math.abs(p.y - y) > far * 0.5 + 30) return;
      const d = Math.sqrt((p.x - x) ** 2 + (p.z - z) ** 2);
      if (d < near || d > far) return;
      this.pend(K_REACT, now + d / 343 + 0.3 + Math.random() * 1.3, i, CLIP.phoneFilm, durMin + Math.random() * (durMax - durMin), x, z, 1);
      n++;
    });
    return n;
  }

  /** C04 `npcs.cheerAway`: painted people minDist..maxDist m from (x, z) LOCAL cheer / clap / bounce for ~seconds. */
  cheerAt(x: number, z: number, minDist: number, maxDist: number, seconds: number, clapShare: number): number {
    const now = this.now;
    let n = 0;
    const c = this.reactAt;
    c.set(0, 0, 0);
    this.forNear(x, z, maxDist, (i) => {
      if (!this.calmNow(i)) return;
      const p = this.evalPos(i, now, _P);
      const d = Math.sqrt((p.x - x) ** 2 + (p.z - z) ** 2);
      if (d < minDist || d > maxDist) return;
      const r = Math.random();
      const clip = r < clapShare ? CLIP.clap : r < clapShare + (1 - clapShare) * 0.75 ? CLIP.cheer : CLIP.jump;
      this.pend(K_REACT, now + Math.random() * 0.4, i, clip, seconds * (0.85 + Math.random() * 0.35), NaN, NaN, 0.9 + Math.random() * 0.25);
      c.x += p.x;
      c.y += p.y;
      c.z += p.z;
      n++;
    });
    if (n) c.multiplyScalar(1 / n);
    return n;
  }

  /**
   * C04 `npcs.scare` (people panic): no knocks, the panic wave alone. It rolls out from (x, y, z) LOCAL at `speed` m/s;
   * painted people inside `reach` m run from it (then turn and film), marching / looping ones break off too.
   */
  scareAt(x: number, y: number, z: number, reach: number, speed: number): number {
    const now = this.now;
    let n = 0;
    this.forNear(x, z, reach, (i) => {
      if (this.busy[i]) return;
      const p = this.evalPos(i, now, _P);
      if (Math.abs(p.y - y) > 40) return;
      const d = Math.sqrt((p.x - x) ** 2 + (p.z - z) ** 2);
      if (d > reach) return;
      this.busy[i] = 2;
      this.pend(K_FLEE, now + d / Math.max(1, speed) + Math.random() * 0.4, i, 0, x, z, 4.6 + Math.random() * 1.8, 10 + Math.random() * 14);
      n++;
    });
    return n;
  }

  /**
   * The stadium wave on every painted stroke within `range` m of (x, z) LOCAL: arms go up in a front sweeping along the
   * stroke's long side (there and back when the queue has room). Returns the people in it; strokes → out[0].
   */
  wave(x: number, z: number, range: number, out?: number[]): number {
    const now = this.now;
    let total = 0;
    let strokes = 0;
    const c = this.reactAt;
    c.set(0, 0, 0);
    const dir0 = Math.random() < 0.5 ? 1 : -1;
    for (const s of this.strokes) {
      if (s.gone || s.count < 6) continue;
      if ((s.cx - x) ** 2 + (s.cz - z) ** 2 > range * range) continue;
      const alongX = s.x1 - s.x0 >= s.z1 - s.z0;
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = s.start; i < s.start + s.count; i++) {
        if (this.st[i] !== S_ALIVE) continue;
        const p = this.evalPos(i, now, _P);
        const v = alongX ? p.x : p.z;
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (!(hi > lo)) continue;
      const span = hi - lo;
      const dur = Math.max(1.6, Math.min(7, span / 9));
      const passes = this.pCount + s.count * 4 < this.PQ ? 2 : 1;
      let n = 0;
      for (let i = s.start; i < s.start + s.count; i++) {
        if (this.st[i] !== S_ALIVE || this.MA[i * 4] > 0.5 || this.busy[i]) continue;
        const p = this.evalPos(i, now, _P);
        const u = ((alongX ? p.x : p.z) - lo) / span;
        for (let k = 0; k < passes; k++) {
          const dir = k === 0 ? dir0 : -dir0;
          const f = dir > 0 ? u : 1 - u;
          const t0 = now + 0.3 + k * (dur + 0.8) + f * dur + Math.random() * 0.06;
          this.pend(K_REACT, t0, i, CLIP.cheer, 0.95, NaN, NaN, 1.15);
        }
        n++;
      }
      if (n) {
        strokes++;
        c.x += s.cx * n;
        c.y += ((s.y0 + s.y1) / 2) * n;
        c.z += s.cz * n;
      }
      total += n;
    }
    if (out) out[0] = strokes;
    if (total) c.multiplyScalar(1 / total);
    return total;
  }

  /** Clear the 'queued' mark before a queued launch / flee runs (busy 2 = reserved by a blast). */
  private unreserve(i: number): void {
    if (this.busy[i] === 2) this.busy[i] = 0;
  }

  // ───────────────────────────── dominoes ─────────────────────────────
  private queueTopple(from: number, dir: number, k: number, now: number): void {
    const j = from + dir;
    const s = this.strokeOf(from);
    if (!s || j < s.start || j >= s.start + s.count) return;
    if (this.st[j] !== S_ALIVE || this.bh[j] !== B_DOMINO || this.chain[j] || this.busy[j] === 1) return;
    this.chain[j] = 1;
    const a = this.evalPos(from, now, _P);
    const ax = a.x;
    const az = a.z;
    const b = this.evalPos(j, now, _Q);
    const gap = Math.max(0.4, Math.sqrt((b.x - ax) ** 2 + (b.z - az) ** 2));
    const D = CB.domino;
    const v = D.vStart + (D.vMax - D.vStart) * Math.min(1, k / Math.max(1, D.ramp));
    this.pend(K_DOMINO, now + Math.min(1.2, gap / Math.max(0.5, v)), j, dir, k, 0, 0, 0);
  }

  private topple(i: number, dir: number, k: number, now: number): void {
    if (this.st[i] !== S_ALIVE) return;
    const p = this.evalPos(i, now, _P);
    const fx = Math.sin(p.yaw) * dir;
    const fz = Math.cos(p.yaw) * dir;
    const push = CB.domino.push;
    this.onTopple?.(p.x, p.y, p.z, k);
    this.take(i, fx * push, 0.3, fz * push, SRC_DOMINO, 0);
    this.queueTopple(i, dir, k + 1, now);
  }

  private strokeOf(i: number): StrokeRt | null {
    const id = this.sidx[i];
    for (const s of this.strokes) if (s.def.id === id && i >= s.start && i < s.start + s.count) return s;
    return null;
  }

  /** The first standing domino of the newest domino stroke (or of `strokeId`): `crowd poke`. */
  firstDomino(strokeId = -1, last = false): number {
    for (let k = this.strokes.length - 1; k >= 0; k--) {
      const s = this.strokes[k];
      if (s.gone || s.beh !== B_DOMINO || (strokeId >= 0 && s.def.id !== strokeId)) continue;
      if (last) {
        for (let i = s.start + s.count - 1; i >= s.start; i--) if (this.st[i] === S_ALIVE) return i;
      } else for (let i = s.start; i < s.start + s.count; i++) if (this.st[i] === S_ALIVE) return i;
    }
    return -1;
  }

  poseOf(i: number, out: MemberPose): MemberPose {
    return this.evalPos(i, this.now, out);
  }

  // ───────────────────────────── heads (anticipation) ─────────────────────────────
  /** Static members of stroke s within reach of the line (tx, tz) + t·(vx, vz) look at the threat (LOCAL). */
  lookAt(s: StrokeRt, tx: number, ty: number, tz: number, hold: number): void {
    const now = this.now;
    s.lookUntil = now + hold;
    for (let i = s.start; i < s.start + s.count; i++) {
      if (this.st[i] !== S_ALIVE || this.MA[i * 4] === M_LOOP) continue;
      const p = this.evalPos(i, now, _P);
      const dx = tx - p.x;
      const dz = tz - p.z;
      const dy = ty - (p.y + 1.6);
      let rel = Math.atan2(dx, dz) - p.yaw;
      rel = ((rel + Math.PI) % TAU + TAU) % TAU - Math.PI;
      const q = i * 4;
      this.EX[q] = Math.max(-1.3, Math.min(1.3, rel));
      this.EX[q + 1] = Math.max(-0.6, Math.min(0.4, Math.atan2(-dy, Math.sqrt(dx * dx + dz * dz) + 0.1)));
    }
    this.dirty = true;
  }

  /** Time t (uNpcTime) is now; members of s in the corridor run sideways off the threat's path (front rows). */
  dodge(s: StrokeRt, tx: number, tz: number, vx: number, vz: number, halfW: number, within: number, chance: number): number {
    const now = this.now;
    const sp = Math.sqrt(vx * vx + vz * vz);
    if (sp < 0.5) return 0;
    const ux = vx / sp;
    const uz = vz / sp;
    let n = 0;
    for (let i = s.start; i < s.start + s.count; i++) {
      if (this.st[i] !== S_ALIVE || this.busy[i]) continue;
      const p = this.evalPos(i, now, _P);
      const rx = p.x - tx;
      const rz = p.z - tz;
      const along = rx * ux + rz * uz;
      if (along < 0) continue;
      const tHit = along / sp;
      if (tHit > within) continue;
      const lat = rx * -uz + rz * ux; // + = left of the path
      if (Math.abs(lat) > halfW + 2.5) continue;
      // per-person reflex (stable per slot)
      const h = ((this.uid[i] * 2654435761) >>> 0) / 4294967296;
      if (h > chance) continue;
      const side = lat >= 0 ? 1 : -1;
      const need = halfW + 1.6 - Math.abs(lat);
      const dist = Math.max(2.5, need + 1.5);
      const speed = Math.min(7.5, Math.max(4.5, dist / Math.max(0.35, tHit)));
      this.run(i, -uz * side, ux * side, speed, dist, tx + ux * along, tz + uz * along);
      n++;
    }
    return n;
  }

  // ───────────────────────────── floating origin / lifecycle ─────────────────────────────
  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      const o = i * 16;
      this.mat[o + 12] -= dx;
      this.mat[o + 14] -= dz;
    }
    for (let e = 0; e < this.pCount; e++) {
      const k = this.pK[e];
      if (k === K_RUN_END || k === K_FLEE) {
        this.pA[e] -= dx;
        this.pB[e] -= dz;
      }
    }
    for (const s of this.strokes) {
      s.cx -= dx;
      s.cz -= dz;
      s.x0 -= dx;
      s.x1 -= dx;
      s.z0 -= dz;
      s.z1 -= dz;
      for (let c = 0; c < s.chunks; c++) {
        s.cb[c * 4] -= dx;
        s.cb[c * 4 + 2] -= dz;
      }
    }
    this.dirty = true;
  }

  /** Throttled `npcHit` (audio: thuds) like the NPC system: ≤ 4 per 0.3 s. */
  hitEvent(x: number, y: number, z: number, speed: number): void {
    const t = performance.now();
    if (t > this.hitEvT) {
      this.hitEvT = t + 300;
      this.hitEvN = 0;
    }
    if (this.hitEvN >= 4) return;
    this.hitEvN++;
    this.ctx.events.emit('npcHit', { position: this.v3.set(x, y, z), speed });
  }

  json(): { painted: number; standing: number; down: number; strokes: number; cap: number; draws: number; rebuilds: number; pending: number } {
    return { painted: this.painted(), standing: this.standing, down: this.down, strokes: this.strokes.filter((s) => !s.gone).length, cap: this.liveCap(), draws: this.drawCalls, rebuilds: this.rebuilds, pending: this.pCount };
  }

  dispose(): void {
    for (const m of this.meshes) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
      m.dispose();
    }
    this.meshes.length = 0;
    if (this.blob) {
      this.blob.geometry.dispose();
      (this.blob.material as THREE.Material).dispose();
      this.blob.dispose();
      this.blob = null;
    }
    this.root.removeFromParent();
    if (this.skin) {
      this.skin = null;
      releaseNpcSkin();
    }
  }
}
