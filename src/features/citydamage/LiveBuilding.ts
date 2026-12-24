import * as THREE from 'three';
import { G, RAPIER, groups, type SurfaceMaterial } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import type { DamageMaterial, DebrisSpawn, FacadeRef } from '../damage/types';
import { DAMAGE } from '../damage/config';
import { CITY } from './config';
import { A_ACC, A_COL, A_EXTRA, A_LOOK, A_MAT, A_PARENT, A_PIECE, A_STYLE, type ChunkMesh } from './ChunkMesh';
import type { RoofMesh } from './RoofMesh';
import type { DustWall } from './DustWall';
import { F_APARTMENT, F_GLASS, F_HOUSE, F_NEON, F_AWNING, MAX_SEC, MAX_SLAB, forEachLayer, type LotRec } from './lots';
import { len3, len2 } from '../../core/math';
import { outcomeRng } from '../../core/take';
import { slabFails } from './rules';
import type { DebrisOpts } from '../../fx/GpuDebris';

export const MAXC = 400;
export const MAXL = 256;
const MAXR = 16;
export const ST_ALIVE = 0, ST_BROKEN = 1, ST_GONE = 2;
export const K_PERIM = 0, K_CORE = 1, K_ATTACH = 2;
export const M_CONCRETE = 0, M_BRICK = 1, M_GLASS = 2, M_NEON = 3, M_SOFT = 4;
export const MAT_NAME: DamageMaterial[] = ['concrete', 'brick', 'glass', 'neon', 'soft'];
const SURF: SurfaceMaterial[] = ['concrete', 'concrete', 'glass', 'glass', 'plastic'];
/** Slab states. */
export const SL_STAND = 0, SL_STACK = 1, SL_GONE = 2;
export const F_PX = 1, F_NX = 2, F_PZ = 4, F_NZ = 8, F_TOP = 16;

/** A damage hit copied out of D01's reused DamageHit (processed a frame later, positions ABSOLUTE). */
export class PendingHit {
  lot: LotRec | null = null;
  ax = 0;
  y = 0;
  az = 0;
  radius = 1;
  base = 0;
  impulse = 0;
  kind = 'explosion';
  inner = 0;
  mode = 0; // 0 linear, 1 smooth, 2 none
  hasDir = false;
  dx = 0;
  dy = 0;
  dz = 0;
  len = 0;
  direct = false;
  part = -1;
  hot = 0;
  /** The player's car made this hit: its pre-impact velocity (punch-through). */
  car = false;
  cvx = 0;
  cvy = 0;
  cvz = 0;
}

/** What a live building needs from the system. */
export interface LiveHost {
  readonly ctx: GameContext;
  readonly chunks: ChunkMesh;
  readonly roofs: RoofMesh;
  readonly dust: DustWall;
  /** The building came all the way down (rubble + dust wall + free). */
  buildingDown(b: LiveBuilding): void;
  /** The falling block is all crushed but a stump still stands (the director's impact beat). */
  stackLanded(b: LiveBuilding): void;
  /** D03: a toppled block hit the ground and shattered (stats, ruin when no stump is left). */
  toppleDown(b: LiveBuilding): void;
}

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _UP = new THREE.Vector3(0, 1, 0);
const _blow: DebrisOpts = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), count: 0, speed: 0, spread: 1, size: 0.1, kind: 'glass' };
const _resist = new Float32Array(5);

/**
 * One live building (D02): the lot's sections cut into a fracture set. Per slab (1–3 floors) and section, the
 * perimeter bays (≈ 6 m) are chunks wrapped round one concrete core; thin trims (fins, parapets, awnings, signs)
 * ride their slab as single chunks. Chunks are SoA arrays (pooled object, ≤ 400 chunks), drawn by ChunkMesh in one
 * contiguous slot range; colliders are merged runs of intact chunks per layer on one fixed body. Hits are
 * re-evaluated per chunk with D01's formula; broken chunks fly as D01 facade debris; slabs losing support pancake
 * the floors above (crush front, dust rings, dying lights, office paper) down to a rubble pile.
 */
export class LiveBuilding {
  lot!: LotRec;
  /** The chunk mesh of the lot's set (main one, or the set's own material). */
  cm!: ChunkMesh;
  n = 0;
  /** Chunk slots allocated for this building (build never exceeds it). */
  cap = MAXC;
  slot0 = -1;
  rSlot0 = -1;
  nR = 0;
  // ── chunks (SoA) ──
  readonly sec = new Uint8Array(MAXC);
  readonly slab = new Uint8Array(MAXC);
  readonly kind = new Uint8Array(MAXC);
  readonly state = new Uint8Array(MAXC);
  readonly mat = new Uint8Array(MAXC);
  readonly hp = new Float32Array(MAXC);
  readonly layer = new Int16Array(MAXC);
  readonly gx = new Uint8Array(MAXC);
  readonly gz = new Uint8Array(MAXC);
  readonly face = new Uint8Array(MAXC);
  readonly px = new Float32Array(MAXC);
  readonly py = new Float32Array(MAXC);
  readonly pz = new Float32Array(MAXC);
  readonly sx = new Float32Array(MAXC);
  readonly sy = new Float32Array(MAXC);
  readonly sz = new Float32Array(MAXC);
  readonly base = new Float32Array(MAXC * 16);
  // ── layers (section × slab) ──
  nL = 0;
  readonly lSec = new Uint8Array(MAXL);
  readonly lSlab = new Uint8Array(MAXL);
  readonly lNx = new Uint8Array(MAXL);
  readonly lNz = new Uint8Array(MAXL);
  readonly lY = new Float32Array(MAXL);
  readonly lH = new Float32Array(MAXL);
  readonly lCore = new Int16Array(MAXL);
  readonly lAttach = new Int16Array(MAXL);
  readonly lDirty = new Uint8Array(MAXL);
  readonly lPeeled = new Uint8Array(MAXL);
  readonly lGrid = new Int16Array(MAXL * 64);
  readonly lCols: RAPIER.Collider[][] = Array.from({ length: MAXL }, () => []);
  readonly layerOf = new Int16Array(MAX_SEC * MAX_SLAB);
  // ── slabs ──
  readonly perimT = new Uint16Array(MAX_SLAB);
  readonly perimA = new Uint16Array(MAX_SLAB);
  readonly coreT = new Uint16Array(MAX_SLAB);
  readonly coreA = new Uint16Array(MAX_SLAB);
  readonly slabState = new Uint8Array(MAX_SLAB);
  readonly slabDie = new Float32Array(MAX_SLAB);
  readonly slabLight = new Float32Array(MAX_SLAB);
  // ── roofs / tanks ──
  readonly rKind = new Uint8Array(MAXR);
  readonly rSlab = new Uint8Array(MAXR);
  readonly rState = new Uint8Array(MAXR);
  readonly rBase = new Float32Array(MAXR * 16);
  readonly rIdx = new Uint8Array(MAXR);
  // ── physics ──
  body: RAPIER.RigidBody | null = null;
  /** Collider tier: exact (merged runs of intact chunks, holes open) or coarse (one cuboid per standing layer). */
  detailed = true;
  // ── status ──
  bornT = 0;
  lastHitT = 0;
  supportDirty = false;
  broken = 0;
  // ── collapse ──
  collapsing = false;
  colT = 0;
  stackBottom = 0;
  /** Highest slab of the falling stack (slabs above it were already gone). */
  stackTop = 0;
  stumpTop = -1;
  crushY = 0;
  rubbleAcc = 0;
  vel = 0;
  off = 0;
  offPrev = 0;
  lastCrush = -1;
  leanX = 0;
  leanZ = 0;
  leanMax = 0;
  /** The failed slab's remaining mass was off-centre (a real lean, D03's topple case). */
  unbalanced = false;
  theta = 0;
  thetaPrev = 0;
  lightsActive = false;
  paperT = 0;
  paperUntil = 0;
  hasStack = false;
  // ── D03 topple: the stack is driven by an external rigid transform (LOCAL x' = extQ·x + extT) ──
  toppling = false;
  /** Bumped by build() / release(): D03 drops a fall whose building was released or reused. */
  gen = 0;
  readonly extQ = new THREE.Quaternion();
  readonly extT = new THREE.Vector3();
  // ── scratch ──
  private slx = new Float32Array(MAX_SEC);
  private sly = new Float32Array(MAX_SEC);
  private slz = new Float32Array(MAX_SEC);
  private sex = new Float32Array(MAX_SEC);
  private sey = new Float32Array(MAX_SEC);
  private sez = new Float32Array(MAX_SEC);
  private dbI = new Int16Array(MAXC);
  private dbV = new Float32Array(MAXC * 3);
  private dbHot = new Float32Array(MAXC);
  private dbN = 0;
  /** Peeled skins waiting for the collider rebuild: si, x, y, z, sx, sy, sz, vx, vy, vz. */
  private pkQ = new Float32Array(8 * 10);
  private pkN = 0;
  private spawnTmp: DebrisSpawn = { position: new THREE.Vector3(), quaternion: new THREE.Quaternion(), half: new THREE.Vector3(), look: 'facade', shape: 'box' };
  private facadeTmp: FacadeRef = { style: 0, seed: 0, floorH: 3, baseOff: 0, groundH: 0, lit: 0, color: 0, accent: 0, parent: new THREE.Vector3(), offset: new THREE.Vector3() };
  private R = new Float32Array(9);
  private bt = new Float32Array(3);

  /** F03 director subject: the falling block's top centre while collapsing (child of the main chunk root). */
  readonly subject = new THREE.Object3D();

  constructor(private host: LiveHost) {
    this.subject.name = 'citydamage-collapse-subject';
    host.chunks.root.add(this.subject);
  }

  private get ctx(): GameContext {
    return this.host.ctx;
  }

  // ─────────────────────────────── build ───────────────────────────────
  /** Cut the lot into chunks (instances only, no geometry), write the instance range, build colliders. */
  build(lot: LotRec, cm: ChunkMesh, slot0: number, rSlot0: number, t: number): void {
    this.lot = lot;
    this.cm = cm;
    this.gen++;
    this.toppling = false;
    this.extQ.identity();
    this.extT.set(0, 0, 0);
    this.slot0 = slot0;
    this.rSlot0 = rSlot0;
    this.n = 0;
    this.nL = 0;
    this.nR = 0;
    this.bornT = t;
    this.lastHitT = t;
    this.supportDirty = false;
    this.broken = 0;
    this.collapsing = false;
    this.hasStack = false;
    this.detailed = true; // activated by a hit: exact colliders until it is far and quiet
    this.off = this.offPrev = 0;
    this.theta = this.thetaPrev = 0;
    this.lightsActive = false;
    this.paperUntil = 0;
    this.layerOf.fill(-1);
    this.perimT.fill(0);
    this.perimA.fill(0);
    this.coreT.fill(0);
    this.coreA.fill(0);
    this.slabState.fill(SL_STAND);
    this.slabDie.fill(Infinity);
    this.slabLight.fill(1);
    const H = CITY.hp;
    for (let si = 0; si < lot.secs.length && si < MAX_SEC; si++) {
      const s = lot.secs[si];
      const y0 = s.y - lot.y;
      forEachLayer(lot, s, (j, a, e) => {
        if (this.nL >= MAXL) return;
        const L = this.nL++;
        this.lSec[L] = si;
        this.lSlab[L] = j;
        this.lY[L] = a - y0;
        this.lH[L] = e - a;
        this.lCore[L] = -1;
        this.lAttach[L] = -1;
        this.lDirty[L] = 0;
        this.lPeeled[L] = 0;
        this.lCols[L].length = 0;
        this.layerOf[si * MAX_SLAB + j] = L;
        const ly = a - y0, lh = e - a;
        if (!s.structural) {
          const i = this.addChunk(si, j, L, K_ATTACH, 0, 0, 0, ly, 0, s.w, lh, s.d);
          if (i >= 0) {
            this.lAttach[L] = i;
            this.mat[i] = s.style === F_NEON ? M_NEON : s.style === F_AWNING ? M_SOFT : M_CONCRETE;
            this.hp[i] = H.attach;
          }
          return;
        }
        const nx = s.nx, nz = s.nz;
        this.lNx[L] = nx;
        this.lNz[L] = nz;
        const cw = s.w / nx, cd = s.d / nz;
        const g0 = L * 64;
        const store = s.groundH > 0 && s.baseOff < 0.01 && ly < s.groundH - 0.2;
        const pm = s.style === F_GLASS ? M_GLASS : store ? M_GLASS : s.style === F_HOUSE || s.style === F_APARTMENT ? M_BRICK : M_CONCRETE;
        const php = s.style === F_GLASS ? H.glass : store ? H.storefront : pm === M_BRICK ? H.brick : H.concrete;
        for (let gz = 0; gz < nz; gz++) {
          for (let gx = 0; gx < nx; gx++) {
            const per = gx === 0 || gx === nx - 1 || gz === 0 || gz === nz - 1;
            this.lGrid[g0 + gz * nx + gx] = -1;
            if (!per) continue;
            const i = this.addChunk(si, j, L, K_PERIM, gx, gz, -s.w / 2 + (gx + 0.5) * cw, ly, -s.d / 2 + (gz + 0.5) * cd, cw, lh, cd);
            if (i < 0) continue;
            this.lGrid[g0 + gz * nx + gx] = i;
            this.mat[i] = pm;
            this.hp[i] = php;
            this.perimT[j]++;
            this.perimA[j]++;
          }
        }
        if (nx > 2 && nz > 2) {
          const i = this.addChunk(si, j, L, K_CORE, 0, 0, 0, ly, 0, s.w - 2 * cw, lh, s.d - 2 * cd);
          if (i >= 0) {
            this.lCore[L] = i;
            this.mat[i] = M_CONCRETE;
            this.hp[i] = H.core;
            this.coreT[j]++;
            this.coreA[j]++;
          }
        }
      });
    }
    // roofs + tanks ride the slab they sit on
    const nr = Math.min(MAXR, lot.roofs.length + lot.tanks.length);
    for (let k = 0; k < nr; k++) {
      const isTank = k >= lot.roofs.length;
      const idx = isTank ? k - lot.roofs.length : k;
      const y = isTank ? lot.tanks[idx].y : lot.roofs[idx].y;
      this.rKind[k] = isTank ? 1 : 0;
      this.rIdx[k] = idx;
      this.rSlab[k] = lot.slabAt(y - lot.y - 0.2);
      this.rState[k] = ST_ALIVE;
    }
    this.nR = rSlot0 >= 0 ? nr : 0;
    this.writeAll();
    this.body = this.makeBody();
    for (let L = 0; L < this.nL; L++) this.buildColliders(L);
  }

  private addChunk(si: number, slab: number, L: number, kind: number, gx: number, gz: number, px: number, py: number, pz: number, sx: number, sy: number, sz: number): number {
    if (this.n >= this.cap || this.n >= MAXC) return -1;
    const i = this.n++;
    const s = this.lot.secs[si];
    this.sec[i] = si;
    this.slab[i] = slab;
    this.kind[i] = kind;
    this.state[i] = ST_ALIVE;
    this.layer[i] = L;
    this.gx[i] = gx;
    this.gz[i] = gz;
    this.px[i] = px;
    this.py[i] = py;
    this.pz[i] = pz;
    this.sx[i] = Math.max(0.05, sx);
    this.sy[i] = Math.max(0.05, sy);
    this.sz[i] = Math.max(0.05, sz);
    const e = 0.02;
    let f = 0;
    if (px + sx / 2 >= s.w / 2 - e) f |= F_PX;
    if (px - sx / 2 <= -s.w / 2 + e) f |= F_NX;
    if (pz + sz / 2 >= s.d / 2 - e) f |= F_PZ;
    if (pz - sz / 2 <= -s.d / 2 + e) f |= F_NZ;
    if (py + sy >= s.h - e) f |= F_TOP;
    if (kind === K_CORE) f &= F_TOP;
    this.face[i] = f;
    return i;
  }

  /** Rest matrix (root-relative) of chunk i: section T·R × T(piece) × S(size). */
  private composeBase(i: number): void {
    const s = this.lot.secs[this.sec[i]];
    const cm = this.cm;
    const c = s.cos, sn = s.sin;
    const ox = s.ax - cm.rootAbsX, oy = s.y, oz = s.az - cm.rootAbsZ;
    const X = this.px[i], Y = this.py[i], Z = this.pz[i];
    const sx = this.sx[i], sy = this.sy[i], sz = this.sz[i];
    const B = this.base, o = i * 16;
    B[o] = c * sx;
    B[o + 1] = 0;
    B[o + 2] = -sn * sx;
    B[o + 3] = 0;
    B[o + 4] = 0;
    B[o + 5] = sy;
    B[o + 6] = 0;
    B[o + 7] = 0;
    B[o + 8] = sn * sz;
    B[o + 9] = 0;
    B[o + 10] = c * sz;
    B[o + 11] = 0;
    B[o + 12] = ox + c * X + sn * Z;
    B[o + 13] = oy + Y;
    B[o + 14] = oz - sn * X + c * Z;
    B[o + 15] = 1;
  }

  private writeChunk(i: number): void {
    const cm = this.cm;
    const slot = this.slot0 + i;
    const s = this.lot.secs[this.sec[i]];
    this.composeBase(i);
    const M = cm.M, o = slot * 16, b = i * 16;
    for (let q = 0; q < 16; q++) M[o + q] = this.base[b + q];
    const o3 = slot * 3, o4 = slot * 4;
    cm.C[o3] = s.cr;
    cm.C[o3 + 1] = s.cg;
    cm.C[o3 + 2] = s.cb;
    cm.ST[o4] = s.style;
    cm.ST[o4 + 1] = s.seed;
    cm.ST[o4 + 2] = s.floorH;
    cm.ST[o4 + 3] = s.baseOff;
    cm.EX[o4] = s.groundH;
    cm.EX[o4 + 1] = s.lit * this.slabLight[this.slab[i]];
    cm.EX[o4 + 2] = s.tower;
    cm.EX[o4 + 3] = 0;
    cm.AC[o3] = s.ar;
    cm.AC[o3 + 1] = s.ag;
    cm.AC[o3 + 2] = s.ab;
    cm.PC[o4] = this.px[i];
    cm.PC[o4 + 1] = this.py[i];
    cm.PC[o4 + 2] = this.pz[i];
    cm.PC[o4 + 3] = 0;
    cm.PA[o4] = s.w;
    cm.PA[o4 + 1] = s.h;
    cm.PA[o4 + 2] = s.d;
    // night glow of its fracture faces (rooms seen through the holes) = the slab's lit level
    cm.PA[o4 + 3] = s.lit * this.slabLight[this.slab[i]];
    cm.LK[o4] = 0;
    cm.LK[o4 + 1] = 0;
    cm.LK[o4 + 2] = 0;
    cm.LK[o4 + 3] = 0;
  }

  private writeAll(): void {
    const cm = this.cm;
    for (let i = 0; i < this.n; i++) this.writeChunk(i);
    const a = this.slot0, b = this.slot0 + Math.max(0, this.n - 1);
    for (const at of [A_MAT, A_COL, A_STYLE, A_EXTRA, A_ACC, A_PIECE, A_PARENT, A_LOOK]) cm.markRange(at, a, b);
    // roofs / tanks
    const rm = this.host.roofs;
    const lot = this.lot;
    for (let k = 0; k < this.nR; k++) {
      const slot = this.rSlot0 + k;
      const o = k * 16;
      const B = this.rBase;
      const ox = this.host.chunks.rootAbsX, oz = this.host.chunks.rootAbsZ; // roofs live in the main mesh's frame
      let color: number;
      if (this.rKind[k] === 0) {
        const r = lot.roofs[this.rIdx[k]];
        _q.setFromAxisAngle(_UP, r.yaw);
        _m.compose(_v.set(r.ax - ox, r.y, r.az - oz), _q, _v2.set(r.w, r.h, r.d));
        color = r.color;
      } else {
        const t = lot.tanks[this.rIdx[k]];
        _m.compose(_v.set(t.ax - ox, t.y, t.az - oz), _q.identity(), _v2.set(t.r, t.h, t.r));
        color = t.color;
      }
      _m.toArray(B, o);
      for (let q = 0; q < 16; q++) rm.M[slot * 16 + q] = B[o + q];
      _c.setHex(color);
      rm.C[slot * 3] = _c.r;
      rm.C[slot * 3 + 1] = _c.g;
      rm.C[slot * 3 + 2] = _c.b;
      rm.W[slot] = this.rKind[k];
      rm.mark(slot);
    }
  }

  // ─────────────────────────────── physics ───────────────────────────────
  private makeBody(): RAPIER.RigidBody | null {
    const lot = this.lot;
    const o = this.ctx.origin.offset;
    try {
      const desc = RAPIER.RigidBodyDesc.fixed()
        .setTranslation(lot.ax - o.x, lot.y, lot.az - o.z)
        .setRotation({ x: 0, y: Math.sin(lot.yaw / 2), z: 0, w: Math.cos(lot.yaw / 2) });
      return this.ctx.physics.world.createRigidBody(desc);
    } catch (err) {
      reportError('[citydamage] body failed', err);
      return null;
    }
  }

  private addCuboid(L: number, cx: number, cy: number, cz: number, hx: number, hy: number, hz: number): void {
    const body = this.body;
    if (!body || hx < 0.02 || hy < 0.02 || hz < 0.02) return;
    const lot = this.lot;
    const s = lot.secs[this.lSec[L]];
    const o = this.ctx.origin.offset;
    const sxl = s.ax - o.x, szl = s.az - o.z;
    const wx = sxl + s.cos * cx + s.sin * cz, wy = s.y + cy, wz = szl - s.sin * cx + s.cos * cz;
    const dx = wx - (lot.ax - o.x), dz = wz - (lot.az - o.z);
    const lx = lot.cos * dx - lot.sin * dz, lz = lot.sin * dx + lot.cos * dz;
    const dyaw = s.yaw - lot.yaw;
    try {
      const desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz)
        .setTranslation(lx, wy - lot.y, lz)
        .setRotation({ x: 0, y: Math.sin(dyaw / 2), z: 0, w: Math.cos(dyaw / 2) })
        .setFriction(0.9)
        .setCollisionGroups(groups(G.WORLD, G.ALL));
      const col = this.ctx.physics.world.createCollider(desc, body);
      this.ctx.physics.tag(col, { kind: 'building', material: s.style === F_GLASS ? 'glass' : 'concrete', id: lot.id, data: { citydamage: lot.set.name } });
      this.lCols[L].push(col);
    } catch (err) {
      reportError('[citydamage] collider failed', err);
    }
  }

  private clearColliders(L: number): void {
    const cols = this.lCols[L];
    for (const c of cols) this.ctx.physics.removeCollider(c);
    cols.length = 0;
  }

  /** Merged runs of intact chunks (one cuboid when the layer is whole). Falling / gone layers: none. */
  private buildColliders(L: number): void {
    this.clearColliders(L);
    this.lDirty[L] = 0;
    if (this.slabState[this.lSlab[L]] !== SL_STAND) return;
    const s = this.lot.secs[this.lSec[L]];
    const y0 = this.lY[L], h = this.lH[L], cy = y0 + h / 2, hy = h / 2;
    const at = this.lAttach[L];
    if (at >= 0) {
      // trims: only big ones collide (fins, crowns); awnings / signs / parapet caps are drive-through
      if (this.state[at] === ST_ALIVE && Math.min(this.sx[at], this.sz[at]) >= 0.5 && this.sy[at] >= 1.5) {
        this.addCuboid(L, this.px[at], cy, this.pz[at], this.sx[at] / 2, hy, this.sz[at] / 2);
      }
      return;
    }
    const nx = this.lNx[L], nz = this.lNz[L], g0 = L * 64;
    const core = this.lCore[L];
    let whole = this.lPeeled[L] === 0 && (core < 0 || this.state[core] === ST_ALIVE);
    if (whole) {
      for (let k = 0; k < nx * nz; k++) {
        const i = this.lGrid[g0 + k];
        if (i >= 0 && this.state[i] !== ST_ALIVE) {
          whole = false;
          break;
        }
      }
    }
    if (whole) {
      this.addCuboid(L, 0, cy, 0, s.w / 2, hy, s.d / 2);
      return;
    }
    if (!this.detailed) {
      // coarse tier (far and quiet): one cuboid round the layer's intact chunks
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let k = 0; k <= nx * nz; k++) {
        const i = k < nx * nz ? this.lGrid[g0 + k] : core;
        if (i < 0 || this.state[i] !== ST_ALIVE) continue;
        const hx = this.sx[i] / 2, hz = this.sz[i] / 2;
        if (this.px[i] - hx < x0) x0 = this.px[i] - hx;
        if (this.px[i] + hx > x1) x1 = this.px[i] + hx;
        if (this.pz[i] - hz < z0) z0 = this.pz[i] - hz;
        if (this.pz[i] + hz > z1) z1 = this.pz[i] + hz;
      }
      if (x1 > x0 && z1 > z0) this.addCuboid(L, (x0 + x1) / 2, cy, (z0 + z1) / 2, (x1 - x0) / 2, hy, (z1 - z0) / 2);
      return;
    }
    // rows (gz = 0 and gz = nz-1) run along x; columns (gx = 0, nx-1) run along z between them
    const rows = nz > 1 ? [0, nz - 1] : [0];
    for (const gz of rows) {
      let start = -1, zMin = 0, zMax = 0;
      for (let gx = 0; gx <= nx; gx++) {
        const i = gx < nx ? this.lGrid[g0 + gz * nx + gx] : -1;
        const ok = i >= 0 && this.state[i] === ST_ALIVE;
        if (ok) {
          const a = this.pz[i] - this.sz[i] / 2, b = this.pz[i] + this.sz[i] / 2;
          if (start < 0) {
            start = gx;
            zMin = a;
            zMax = b;
          } else {
            zMin = Math.max(zMin, a);
            zMax = Math.min(zMax, b);
          }
        } else if (start >= 0) {
          const i0 = this.lGrid[g0 + gz * nx + start], i1 = this.lGrid[g0 + gz * nx + gx - 1];
          const x0 = this.px[i0] - this.sx[i0] / 2, x1 = this.px[i1] + this.sx[i1] / 2;
          this.addCuboid(L, (x0 + x1) / 2, cy, (zMin + zMax) / 2, (x1 - x0) / 2, hy, (zMax - zMin) / 2);
          start = -1;
        }
      }
    }
    if (nx >= 1 && nz > 2) {
      const cols = nx > 1 ? [0, nx - 1] : [0];
      for (const gx of cols) {
        let start = -1, xMin = 0, xMax = 0;
        for (let gz = 1; gz <= nz - 1; gz++) {
          const i = gz < nz - 1 ? this.lGrid[g0 + gz * nx + gx] : -1;
          const ok = i >= 0 && this.state[i] === ST_ALIVE;
          if (ok) {
            const a = this.px[i] - this.sx[i] / 2, b = this.px[i] + this.sx[i] / 2;
            if (start < 0) {
              start = gz;
              xMin = a;
              xMax = b;
            } else {
              xMin = Math.max(xMin, a);
              xMax = Math.min(xMax, b);
            }
          } else if (start >= 0) {
            const i0 = this.lGrid[g0 + start * nx + gx], i1 = this.lGrid[g0 + (gz - 1) * nx + gx];
            const z0 = this.pz[i0] - this.sz[i0] / 2, z1 = this.pz[i1] + this.sz[i1] / 2;
            this.addCuboid(L, (xMin + xMax) / 2, cy, (z0 + z1) / 2, (xMax - xMin) / 2, hy, (z1 - z0) / 2);
            start = -1;
          }
        }
      }
    }
    if (core >= 0 && this.state[core] === ST_ALIVE) this.addCuboid(L, this.px[core], cy, this.pz[core], this.sx[core] / 2, hy, this.sz[core] / 2);
  }

  /** Collider tier switch (CityDamage ranks live buildings by distance): rebuilds every standing layer now. */
  setDetailed(on: boolean): void {
    if (this.detailed === on) return;
    this.detailed = on;
    for (let L = 0; L < this.nL; L++) if (this.slabState[this.lSlab[L]] === SL_STAND) this.buildColliders(L);
  }

  // ─────────────────────────────── damage ───────────────────────────────
  /** Re-evaluate every intact chunk against a hit (D01's falloff × material formula). Returns chunks broken. */
  applyHit(h: PendingHit, t: number): number {
    const lot = this.lot;
    // a coarse (far) building that gets hit goes exact first: debris must not spawn inside a whole-layer cuboid
    const promote = !this.detailed;
    if (promote) {
      this.detailed = true;
      this.lDirty.fill(1, 0, this.nL);
    }
    const o = this.ctx.origin.offset;
    const bx = h.ax - o.x, by = h.y, bz = h.az - o.z;
    const ns = Math.min(lot.secs.length, MAX_SEC);
    const beam = h.len > 0 && h.hasDir;
    const ex = bx + h.dx * h.len, ey = by + h.dy * h.len, ez = bz + h.dz * h.len;
    for (let si = 0; si < ns; si++) {
      const s = lot.secs[si];
      const dx = bx - (s.ax - o.x), dz = bz - (s.az - o.z);
      this.slx[si] = s.cos * dx - s.sin * dz;
      this.slz[si] = s.sin * dx + s.cos * dz;
      this.sly[si] = by - s.y;
      if (beam) {
        const fx = ex - (s.ax - o.x), fz = ez - (s.az - o.z);
        this.sex[si] = s.cos * fx - s.sin * fz;
        this.sez[si] = s.sin * fx + s.cos * fz;
        this.sey[si] = ey - s.y;
      }
    }
    const kind = h.kind;
    for (let m = 0; m < 5; m++) _resist[m] = resistOf(MAT_NAME[m], kind);
    const shake = kind === 'shake';
    const r = Math.max(0.05, h.radius), inner = h.inner;
    const nSl = lot.nSlabs;
    const P = CITY.peel;
    let peels = 0;
    let broken = 0;
    this.dbN = 0;
    this.pkN = 0;
    this.lastHitT = t;
    const big = kind === 'explosion' || kind === 'impact' || kind === 'crush' || kind === 'shake' || kind === 'lava';
    for (let i = 0; i < this.n; i++) {
      if (this.state[i] !== ST_ALIVE || this.slabState[this.slab[i]] !== SL_STAND) continue;
      const si = this.sec[i];
      let qx = this.slx[si], qy = this.sly[si], qz = this.slz[si];
      const hx = this.sx[i] / 2, hz = this.sz[i] / 2;
      const cx = this.px[i], cz = this.pz[i], y0 = this.py[i], y1 = y0 + this.sy[i];
      if (beam) {
        const vx = this.sex[si] - qx, vy = this.sey[si] - qy, vz = this.sez[si] - qz;
        const vv = vx * vx + vy * vy + vz * vz;
        const u = vv > 1e-9 ? Math.max(0, Math.min(1, ((cx - qx) * vx + ((y0 + y1) / 2 - qy) * vy + (cz - qz) * vz) / vv)) : 0;
        qx += vx * u;
        qy += vy * u;
        qz += vz * u;
      }
      const kx = qx < cx - hx ? cx - hx : qx > cx + hx ? cx + hx : qx;
      const ky = qy < y0 ? y0 : qy > y1 ? y1 : qy;
      const kz = qz < cz - hz ? cz - hz : qz > cz + hz ? cz + hz : qz;
      const d = len3(qx - kx, qy - ky, qz - kz);
      const touching = h.direct && d < 0.6;
      if (d > r && !touching) continue;
      let f = 1;
      if (!touching) {
        if (inner > 0 && d + len3(hx, (y1 - y0) / 2, hz) < inner) continue;
        const de = Math.max(d, inner) / r;
        f = h.mode === 2 ? 1 : h.mode === 1 ? (1 - de * de) * (1 - de * de) : 1 - de;
        if (f <= 0) continue;
      }
      let amount = h.base * f * _resist[this.mat[i]];
      // quakes bring towers down from the base: the lowest slabs take the shake
      if (shake) amount *= 1.8 * Math.pow(1 - this.slab[i] / Math.max(1, nSl), 2) + 0.1;
      if (!(amount >= 1)) continue;
      if (amount >= this.hp[i]) {
        const excess = amount - this.hp[i];
        this.hp[i] = 0;
        // direction: the hit's own (impacts, beams) else from the blast centre to the chunk
        let dxw: number, dyw: number, dzw: number;
        if (h.hasDir && (beam || kind === 'impact' || h.direct)) {
          dxw = h.dx;
          dyw = h.dy;
          dzw = h.dz;
        } else {
          this.centre(i, _v);
          dxw = _v.x - bx;
          dyw = _v.y - by;
          dzw = _v.z - bz;
          const l = len3(dxw, dyw, dzw) || 1;
          dxw /= l;
          dyw /= l;
          dzw /= l;
        }
        const sp = Math.min(40, h.impulse * f * CITY.debrisK);
        this.breakChunk(i, dxw * sp, dyw * sp + CITY.debrisUp, dzw * sp, kind === 'explosion' ? Math.min(1, 0.3 + f) : 0);
        broken++;
        if (big && excess > 1 && this.kind[i] !== K_ATTACH) broken += this.sagFrom(i, excess * CITY.sag);
      } else {
        this.hp[i] -= amount;
        if (big && peels < P.max && f >= P.fMin && f <= P.fMax && this.kind[i] !== K_CORE && this.peel(i, bx, bz, h.impulse * f)) peels++;
      }
    }
    if (broken > 0 || peels > 0 || promote) this.flushPhysics();
    if (broken > 0) this.supportDirty = true;
    return broken;
  }

  /** Excess damage sags into the chunks above a broken one (storefront hits bring the bays above down on you). */
  private sagFrom(i: number, dmg: number): number {
    let n = 0, j = i;
    let guard = 0;
    while (dmg > 1 && guard++ < 6) {
      const up = this.above(j);
      if (up < 0 || this.state[up] !== ST_ALIVE || this.slabState[this.slab[up]] !== SL_STAND) break;
      if (dmg < this.hp[up]) {
        this.hp[up] -= dmg;
        break;
      }
      dmg = (dmg - this.hp[up]) * CITY.sag;
      this.hp[up] = 0;
      // sagging out and down (onto whatever is under it)
      const s = this.lot.secs[this.sec[up]];
      const f = this.face[up];
      let ox = 0, oz = 0;
      if (f & F_PX) ox = 1;
      else if (f & F_NX) ox = -1;
      if (f & F_PZ) oz = 1;
      else if (f & F_NZ) oz = -1;
      const wx = s.cos * ox + s.sin * oz, wz = -s.sin * ox + s.cos * oz;
      this.breakChunk(up, wx * 1.6, -0.5, wz * 1.6, 0);
      n++;
      j = up;
    }
    return n;
  }

  /** The chunk directly above i (same section, next slab, same bay), or -1. */
  private above(i: number): number {
    const L = this.layer[i];
    const si = this.lSec[L], j = this.lSlab[L] + 1;
    if (j >= MAX_SLAB) return -1;
    const L2 = this.layerOf[si * MAX_SLAB + j];
    if (L2 < 0) return -1;
    if (this.kind[i] === K_CORE) return this.lCore[L2];
    if (this.kind[i] === K_ATTACH) return this.lAttach[L2];
    const nx = this.lNx[L2];
    if (nx !== this.lNx[L]) return -1;
    return this.lGrid[L2 * 64 + this.gz[i] * nx + this.gx[i]];
  }

  /** LOCAL centre of chunk i (stack transform included). */
  centre(i: number, out: THREE.Vector3): THREE.Vector3 {
    const B = this.base, o = i * 16;
    const root = this.cm.root.position;
    out.set(B[o + 12] + B[o + 4] * 0.5 + root.x, B[o + 13] + B[o + 5] * 0.5, B[o + 14] + B[o + 6] * 0.5 + root.z);
    if (this.hasStack && this.slabState[this.slab[i]] === SL_STACK) this.applyBlock(out, root);
    return out;
  }

  private breakChunk(i: number, vx: number, vy: number, vz: number, hot: number): void {
    if (this.state[i] !== ST_ALIVE) return;
    this.state[i] = ST_BROKEN;
    this.broken++;
    this.cm.hide(this.slot0 + i);
    const j = this.slab[i];
    if (this.kind[i] === K_PERIM && this.perimA[j] > 0) this.perimA[j]--;
    else if (this.kind[i] === K_CORE && this.coreA[j] > 0) this.coreA[j]--;
    this.lDirty[this.layer[i]] = 1;
    if (this.dbN < MAXC) {
      const k = this.dbN++;
      this.dbI[k] = i;
      this.dbV[k * 3] = vx;
      this.dbV[k * 3 + 1] = vy;
      this.dbV[k * 3 + 2] = vz;
      this.dbHot[k] = hot;
    }
  }

  /** Peel a 0.4 m skin off the outer face of chunk i facing the blast (it keeps its support). */
  private peel(i: number, bx: number, bz: number, imp: number): boolean {
    const f = this.face[i] & (F_PX | F_NX | F_PZ | F_NZ);
    if (!f) return false;
    const s = this.lot.secs[this.sec[i]];
    const o = this.ctx.origin.offset;
    const dx = bx - (s.ax - o.x), dz = bz - (s.az - o.z);
    const lx = s.cos * dx - s.sin * dz - this.px[i], lz = s.sin * dx + s.cos * dz - this.pz[i];
    const l = len2(lx, lz) || 1;
    const nx = lx / l, nz = lz / l;
    let best = 0, bestDot = 0.3;
    if (f & F_PX && nx > bestDot) {
      best = F_PX;
      bestDot = nx;
    }
    if (f & F_NX && -nx > bestDot) {
      best = F_NX;
      bestDot = -nx;
    }
    if (f & F_PZ && nz > bestDot) {
      best = F_PZ;
      bestDot = nz;
    }
    if (f & F_NZ && -nz > bestDot) {
      best = F_NZ;
      bestDot = -nz;
    }
    if (!best) return false;
    const depth = Math.min(CITY.peel.depth, (best === F_PX || best === F_NX ? this.sx[i] : this.sz[i]) * 0.3);
    if (depth < 0.08) return false;
    // skin box (section frame) before shrinking the chunk
    let kx = this.px[i], kz = this.pz[i], ksx = this.sx[i], ksz = this.sz[i];
    let fnx = 0, fnz = 0;
    if (best === F_PX) {
      kx = this.px[i] + this.sx[i] / 2 - depth / 2;
      ksx = depth;
      fnx = 1;
      this.px[i] -= depth / 2;
      this.sx[i] -= depth;
    } else if (best === F_NX) {
      kx = this.px[i] - this.sx[i] / 2 + depth / 2;
      ksx = depth;
      fnx = -1;
      this.px[i] += depth / 2;
      this.sx[i] -= depth;
    } else if (best === F_PZ) {
      kz = this.pz[i] + this.sz[i] / 2 - depth / 2;
      ksz = depth;
      fnz = 1;
      this.pz[i] -= depth / 2;
      this.sz[i] -= depth;
    } else {
      kz = this.pz[i] - this.sz[i] / 2 + depth / 2;
      ksz = depth;
      fnz = -1;
      this.pz[i] += depth / 2;
      this.sz[i] -= depth;
    }
    this.face[i] &= ~best;
    this.writeChunk(i);
    const cm = this.cm;
    const slot = this.slot0 + i;
    cm.mark(A_MAT, slot);
    cm.mark(A_PIECE, slot);
    this.lPeeled[this.layer[i]] = 1;
    this.lDirty[this.layer[i]] = 1;
    // the skin: a facade sheet falling away from the wall
    const wnx = s.cos * fnx + s.sin * fnz, wnz = -s.sin * fnx + s.cos * fnz;
    const sp = 1.5 + Math.min(6, imp * 0.15);
    if (this.pkN < 8) {
      const q = this.pkQ, o2 = this.pkN++ * 10;
      q[o2] = this.sec[i];
      q[o2 + 1] = kx + fnx * 0.06;
      q[o2 + 2] = this.py[i];
      q[o2 + 3] = kz + fnz * 0.06;
      q[o2 + 4] = ksx;
      q[o2 + 5] = this.sy[i];
      q[o2 + 6] = ksz;
      q[o2 + 7] = wnx * sp;
      q[o2 + 8] = 1 + Math.random() * 1.5;
      q[o2 + 9] = wnz * sp;
    }
    return true;
  }

  /** Rebuild dirty layer colliders, THEN spawn the queued debris (no body spawns inside a stale collider). */
  private flushPhysics(): void {
    for (let L = 0; L < this.nL; L++) if (this.lDirty[L]) this.buildColliders(L);
    const fx = this.ctx.fx;
    let dusts = 0, glass = 0;
    for (let k = 0; k < this.dbN; k++) {
      const i = this.dbI[k];
      if (this.mat[i] === M_GLASS && glass < 3) {
        // storefront / curtain-wall bays burst into glass
        glass++;
        this.centre(i, _v);
        try {
          fx.glassShards(_v, 18);
          if (glass === 1) this.ctx.events.emit('glassBreak', { position: _v, shattered: true });
        } catch {
          /* fx */
        }
      }
      const vx = this.dbV[k * 3], vy = this.dbV[k * 3 + 1], vz = this.dbV[k * 3 + 2];
      if (this.kind[i] === K_CORE) this.spawnCore(i, vx, vy, vz);
      else this.spawnPiece(this.sec[i], this.px[i], this.py[i], this.pz[i], this.sx[i], this.sy[i], this.sz[i], vx, vy, vz, this.dbHot[k], true);
      if (dusts < 10) {
        dusts++;
        try {
          this.centre(i, _v);
          fx.dust(_v, Math.min(2, 0.5 + this.sx[i] * this.sz[i] * 0.03));
        } catch {
          /* fx not ready */
        }
      }
    }
    this.dbN = 0;
    const q = this.pkQ;
    for (let k = 0; k < this.pkN; k++) {
      const o = k * 10;
      this.spawnPiece(q[o], q[o + 1], q[o + 2], q[o + 3], q[o + 4], q[o + 5], q[o + 6], q[o + 7], q[o + 8], q[o + 9], 0, false);
    }
    this.pkN = 0;
  }

  /** One facade piece as D01 debris (section frame box: bottom-centre px/py/pz, size). */
  private spawnPiece(si: number, px: number, py: number, pz: number, sx: number, sy: number, sz: number, vx: number, vy: number, vz: number, hot: number, stackAware: boolean): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const s = this.lot.secs[si];
    const o = this.ctx.origin.offset;
    const sp = this.spawnTmp;
    const cx = s.ax - o.x + s.cos * px + s.sin * pz, cz = s.az - o.z - s.sin * px + s.cos * pz;
    sp.position.set(cx, s.y + py + sy / 2, cz);
    sp.quaternion!.setFromAxisAngle(_UP, s.yaw);
    if (stackAware && this.hasStack && this.theta !== 0) {
      // pieces of a leaning stack inherit its tilt
      _q.setFromAxisAngle(_v2.set(this.leanZ, 0, -this.leanX), this.theta);
      sp.quaternion!.premultiply(_q);
    }
    const K = 0.47; // a hair smaller than the hole it leaves (no contact jitter with its neighbours)
    sp.half.set(sx * K, sy * K, sz * K);
    sp.look = 'facade';
    sp.shape = 'box';
    sp.velocity = _v2.set(vx, vy, vz);
    sp.angular = undefined;
    sp.life = CITY.debrisLife;
    sp.hot = hot;
    sp.mass = undefined;
    sp.collide = undefined;
    sp.settle = undefined;
    const f = this.facadeTmp;
    f.style = s.style;
    f.seed = s.seed;
    f.floorH = s.floorH;
    f.baseOff = s.baseOff;
    f.groundH = s.groundH;
    f.lit = s.lit * 0.4;
    f.color = s.color;
    f.accent = s.accent;
    f.parent.set(s.w, s.h, s.d);
    // crop of the parent facade = the piece's own (centred) box
    f.offset.set(px - sx * K + s.w / 2, py + sy * (0.5 - K), pz - sz * K + s.d / 2);
    sp.facade = f;
    try {
      dmg.debris.spawn(sp);
    } catch (err) {
      reportError('[citydamage] debris spawn failed', err);
    }
  }

  /** A broken core: four rough concrete slabs + a burst of grit (no giant flying box). */
  private spawnCore(i: number, vx: number, vy: number, vz: number): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const s = this.lot.secs[this.sec[i]];
    const o = this.ctx.origin.offset;
    const sp = this.spawnTmp;
    const qx = this.sx[i] / 4, qz = this.sz[i] / 4;
    for (let k = 0; k < 4; k++) {
      const lx = this.px[i] + (k & 1 ? qx : -qx), lz = this.pz[i] + (k & 2 ? qz : -qz);
      sp.position.set(s.ax - o.x + s.cos * lx + s.sin * lz, s.y + this.py[i] + this.sy[i] * 0.5, s.az - o.z - s.sin * lx + s.cos * lz);
      sp.quaternion!.setFromAxisAngle(_UP, s.yaw + (Math.random() - 0.5) * 0.3);
      sp.half.set(Math.min(4, qx * 0.9), this.sy[i] * 0.22, Math.min(4, qz * 0.9));
      sp.look = 'concrete';
      sp.shape = 'slab';
      sp.facade = undefined;
      sp.velocity = _v2.set(vx * 0.5 + (Math.random() - 0.5) * 3, vy * 0.5, vz * 0.5 + (Math.random() - 0.5) * 3);
      sp.angular = undefined;
      sp.life = CITY.debrisLife;
      sp.hot = 0;
      sp.mass = undefined;
      try {
        dmg.debris.spawn(sp);
      } catch {
        /* pool not ready */
      }
    }
  }

  // ─────────────────────────────── support + collapse ───────────────────────────────
  /** Lowest slab with < supportFail of its support, or -1. */
  failingSlab(): number {
    const lot = this.lot;
    for (let j = 0; j < lot.nSlabs; j++) {
      if (this.slabState[j] !== SL_STAND) continue;
      // the pure rule (rules.ts) D07's demolition preview runs too
      if (slabFails(this.perimA[j], this.perimT[j], this.coreA[j], this.coreT[j])) return j;
    }
    return -1;
  }

  /** D07: slab j is standing (not falling, not gone). */
  slabStanding(j: number): boolean {
    return this.slabState[j] === SL_STAND;
  }

  /** D07: a LOCAL rest point of slab j → where it is right now (the falling block's transform while slab j rides it). */
  liveOf(j: number, p: THREE.Vector3): THREE.Vector3 {
    if (this.hasStack && j >= 0 && j < MAX_SLAB && this.slabState[j] === SL_STACK) this.applyBlock(p, this.cm.root.position);
    return p;
  }

  /** Slab k fails: it crumbles at once, everything above becomes the falling stack (pancake, maybe leaning). */
  startCollapse(k: number, t: number): void {
    const lot = this.lot;
    const ns = lot.nSlabs;
    k = Math.max(0, Math.min(ns - 1, k));
    // balance of what remains in the failed slab (lot frame): unbalanced → cosmetic lean toward the weak side
    let L = 0, R = 0, F = 0, B = 0;
    const o = this.ctx.origin.offset;
    for (let i = 0; i < this.n; i++) {
      if (this.slab[i] !== k || this.state[i] !== ST_ALIVE || this.kind[i] === K_ATTACH) continue;
      this.centre(i, _v);
      const dx = _v.x - (lot.ax - o.x), dz = _v.z - (lot.az - o.z);
      const lx = lot.cos * dx - lot.sin * dz, lz = lot.sin * dx + lot.cos * dz;
      const m = this.sx[i] * this.sy[i] * this.sz[i];
      if (lx < 0) L += m;
      else R += m;
      if (lz < 0) B += m;
      else F += m;
    }
    const ix = L + R > 0 ? (R - L) / (L + R) : 0, iz = F + B > 0 ? (F - B) / (F + B) : 0;
    const bal = CITY.pancake.balance;
    this.leanX = 0;
    this.leanZ = 0;
    this.leanMax = 0;
    this.unbalanced = Math.abs(ix) > bal || Math.abs(iz) > bal;
    if (this.unbalanced) {
      // lean toward the side that lost its support (opposite to the remaining mass), lot frame → world
      const lx = Math.abs(ix) > bal ? -Math.sign(ix) : 0, lz = Math.abs(iz) > bal ? -Math.sign(iz) : 0;
      const wx = lot.cos * lx + lot.sin * lz, wz = -lot.sin * lx + lot.cos * lz;
      const l = len2(wx, wz) || 1;
      this.leanX = wx / l;
      this.leanZ = wz / l;
      this.leanMax = CITY.pancake.leanMax * Math.min(1, 0.45 + Math.max(Math.abs(ix), Math.abs(iz)));
    } else if (CITY.pancake.wobble > 0) {
      // a balanced pancake still drifts a few degrees (a dead-straight drop reads like an elevator)
      const R = outcomeRng('city.lean', Math.round(lot.ax), Math.round(lot.az), k); // FR-0027
      const a = R() * Math.PI * 2;
      this.leanX = Math.cos(a);
      this.leanZ = Math.sin(a);
      this.leanMax = CITY.pancake.wobble * (0.5 + R() * 0.5);
    }
    this.collapsing = true;
    this.colT = 0;
    this.vel = 0;
    this.off = this.offPrev = 0;
    this.theta = this.thetaPrev = 0;
    this.lastCrush = -1;
    this.stumpTop = k - 1;
    this.stackBottom = k + 1;
    this.rubbleAcc = 0;
    let top = k;
    for (let j = k + 1; j < ns; j++) {
      if (this.slabState[j] !== SL_STAND) continue;
      this.slabState[j] = SL_STACK;
      top = j;
    }
    this.stackTop = top;
    this.hasStack = top > k;
    this.blockFor(1);
    // the failed slab crumbles now
    this.crushSlab(k, false);
    this.rubbleAcc += CITY.pancake.rise * (lot.slabY[k + 1] - lot.slabY[k]);
    this.crushY = lot.slabY[k] + this.rubbleAcc;
    // falling layers lose their colliders
    for (let Lr = 0; Lr < this.nL; Lr++) if (this.slabState[this.lSlab[Lr]] !== SL_STAND) this.clearColliders(Lr);
    // lights die slab by slab, top to bottom (the whole building loses power)
    const step = CITY.lights.step;
    for (let j = 0; j < ns; j++) this.slabDie[j] = t + 0.15 + (ns - 1 - j) * step + CITY.lights.flicker;
    this.lightsActive = true;
    // office paper from towers
    if (lot.top >= CITY.paperMinH) {
      this.paperUntil = t + CITY.paperTime;
      this.paperT = 0;
      this.paper(lot.slabY[k] + (lot.top - lot.slabY[k]) * 0.5, 120);
    }
    if (this.hasStack) this.placeSubject();
    else this.finish(t);
  }

  /** Fixed step of the collapse: the stack falls (g), crushes slab after slab at the crush front. */
  stepCollapse(dt: number, t: number): void {
    if (!this.collapsing || this.toppling) return;
    const lot = this.lot;
    const C = CITY.pancake;
    this.blockFor(1); // crush pieces spawn where the stack is now
    this.colT += dt;
    this.offPrev = this.off;
    this.thetaPrev = this.theta;
    this.vel += C.g * dt;
    this.off -= this.vel * dt;
    if (this.leanMax > 0) {
      const u = Math.min(1, this.colT / Math.max(0.2, C.leanTime));
      this.theta = this.leanMax * u * u * (3 - 2 * u);
    }
    let guard = 0;
    const end = this.stackTop + 1;
    while (this.collapsing && this.stackBottom < end && guard++ < 4) {
      const bottom = lot.slabY[this.stackBottom] + this.off;
      if (bottom > this.crushY) break;
      if (t - this.lastCrush < C.stagger) {
        // held by the floor giving way under it
        this.off = this.crushY - lot.slabY[this.stackBottom];
        this.vel = Math.min(this.vel, 3);
        break;
      }
      this.lastCrush = t;
      const stackN = end - this.stackBottom;
      if (this.stumpTop >= 0 && (stackN >= C.crushDown || stackN >= 0.25 * (this.stumpTop + 1))) {
        // crush-down: the falling block drives through the floor under it
        const j = this.stumpTop--;
        this.crushSlab(j, false);
        this.rubbleAcc += C.rise * (lot.slabY[j + 1] - lot.slabY[j]);
        this.crushY = lot.slabY[j] + this.rubbleAcc;
      } else {
        // crush-up: the block's bottom slab pancakes on the pile
        const j = this.stackBottom++;
        this.crushSlab(j, true);
        this.rubbleAcc += C.rise * (lot.slabY[j + 1] - lot.slabY[j]);
        this.crushY += C.rise * (lot.slabY[j + 1] - lot.slabY[j]);
      }
      this.vel *= C.keep;
      if (this.stackBottom >= end) {
        this.finish(t);
        break;
      }
    }
  }

  private finish(t: number): void {
    this.collapsing = false;
    const hadStack = this.hasStack;
    this.hasStack = false;
    void t;
    if (this.stumpTop < 0) {
      this.host.buildingDown(this);
      return;
    }
    // a stump stays standing: it keeps its colliders, re-check its support
    this.supportDirty = true;
    if (hadStack) this.host.stackLanded(this);
  }

  /**
   * Seconds until the falling block is all crushed (a dry run of stepCollapse's kinematics from the current state at
   * the fixed step, no side effects): the director's predicted impact. groundHit = the stump goes too.
   */
  predictDown(out: { t: number; groundHit: boolean }, dt = 1 / 60): void {
    const lot = this.lot;
    const C = CITY.pancake;
    let vel = this.vel, off = this.off, sb = this.stackBottom, st = this.stumpTop, crushY = this.crushY, acc = this.rubbleAcc;
    const end = this.stackTop + 1;
    let tt = 0, last = -1e9;
    for (let it = 0; it < 1800 && sb < end; it++) {
      tt += dt;
      vel += C.g * dt;
      off -= vel * dt;
      let guard = 0;
      while (sb < end && guard++ < 4) {
        if (lot.slabY[sb] + off > crushY) break;
        if (tt - last < C.stagger) {
          off = crushY - lot.slabY[sb];
          vel = Math.min(vel, 3);
          break;
        }
        last = tt;
        const stackN = end - sb;
        if (st >= 0 && (stackN >= C.crushDown || stackN >= 0.25 * (st + 1))) {
          const j = st--;
          acc += C.rise * (lot.slabY[j + 1] - lot.slabY[j]);
          crushY = lot.slabY[j] + acc;
        } else {
          const j = sb++;
          const r = C.rise * (lot.slabY[j + 1] - lot.slabY[j]);
          acc += r;
          crushY += r;
        }
        vel *= C.keep;
      }
    }
    out.t = tt;
    out.groundHit = st < 0;
  }

  /** Move the director subject to the falling block's top centre (call after writeStack: uses this frame's block). */
  private placeSubject(): void {
    const lot = this.lot;
    const o = this.ctx.origin.offset;
    _v.set(lot.ax - o.x, lot.y + lot.top, lot.az - o.z);
    this.applyBlock(_v, this.cm.root.position);
    const r = this.host.chunks.root.position;
    this.subject.position.set(_v.x - r.x, _v.y - r.y, _v.z - r.z);
  }

  /** Crush slab j (the failed one, a stump floor or the stack's bottom): chunks → a few facade pieces + dust ring. */
  private crushSlab(j: number, inStack: boolean): void {
    const lot = this.lot;
    const o = this.ctx.origin.offset;
    const cx = lot.ax - o.x, cz = lot.az - o.z;
    const yRel = inStack ? this.crushY : lot.slabY[j];
    const y = lot.y + yRel;
    const R = 0.5 * len2(lot.w, lot.d);
    let alive = 0, glassN = 0;
    for (let i = 0; i < this.n; i++) {
      if (this.slab[i] !== j || this.state[i] !== ST_ALIVE) continue;
      alive++;
      if (this.mat[i] === M_GLASS) glassN++;
    }
    const rnd = outcomeRng('city.crush', Math.round(lot.ax), Math.round(lot.az), j); // FR-0027
    const want = Math.min(alive, 4 + Math.round(rnd() * 6));
    let spawned = 0;
    for (let i = 0; i < this.n; i++) {
      if (this.slab[i] !== j || this.state[i] !== ST_ALIVE) continue;
      // facade pieces fly out of the crush front: pick perimeter chunks spread through the slab
      if (spawned < want && this.kind[i] !== K_CORE && rnd() < (want - spawned) / Math.max(1, alive)) {
        this.centre(i, _v);
        const dx = _v.x - cx, dz = _v.z - cz;
        const l = len2(dx, dz) || 1;
        const sp = 3 + rnd() * 6;
        const s = lot.secs[this.sec[i]];
        const vy = inStack ? -this.vel * 0.5 : 0;
        // spawn where it is now (stack offset included)
        const yOff = inStack ? this.off : 0;
        this.spawnPiece(this.sec[i], this.px[i], this.py[i] + yOff, this.pz[i], this.sx[i], this.sy[i], this.sz[i], (dx / l) * sp, vy + 1 + rnd() * 2, (dz / l) * sp, 0, true);
        void s;
        spawned++;
      }
      alive--;
      this.state[i] = ST_GONE;
      this.cm.hide(this.slot0 + i);
    }
    this.slabState[j] = SL_GONE;
    this.perimA[j] = 0;
    this.coreA[j] = 0;
    for (let L = 0; L < this.nL; L++) if (this.lSlab[L] === j) this.clearColliders(L);
    // roofs + tanks of this slab slide off as single pieces
    for (let k = 0; k < this.nR; k++) if (this.rSlab[k] === j && this.rState[k] === ST_ALIVE) this.dropRoof(k, inStack);
    // dust ring at the crush front, a wall at ground level
    const dust = this.host.dust;
    const lvl = this.ctx.quality.level;
    const ringN = lvl === 'low' ? 4 : lvl === 'medium' ? 7 : 10;
    const ground = lot.y;
    dust.ring(cx, y + 1, cz, R * 0.8, ringN, 4 + Math.random() * 3, R * 0.35, R * 0.95, 4.5 + Math.random() * 2, 0.75, ground, 0.8);
    if (y - ground < 14) dust.ring(cx, ground + 2, cz, R * 1.05, ringN, 8, R * 0.4, R * 1.2, 7, 0.8, ground, 0.4);
    // a billow rising off the crush front (the rings hug the ground: seen over the neighbours' roofs, it swallows
    // the falling block's base); rise ≈ up / drag m, taller towers billow higher
    const B = CITY.dust.billow;
    const nb = Math.max(0, Math.round(B.n[lvl] ?? 2));
    const up = 2 + B.up * Math.min(1, lot.top / 60);
    for (let q = 0; q < nb; q++) {
      const a = Math.random() * 6.283, rr = R * (0.3 + Math.random() * 0.6);
      const ca = Math.cos(a), sa = Math.sin(a);
      dust.puff(cx + ca * rr, y + 2 + Math.random() * 4, cz + sa * rr, ca * 1.5, up * (0.7 + Math.random() * 0.6), sa * 1.5,
        R * 0.45, R * B.size, B.life * (0.85 + Math.random() * 0.3), 0.6, B.drag, ground);
    }
    try {
      _v.set(cx, y, cz);
      this.ctx.fx.dust(_v, 2);
    } catch {
      /* fx */
    }
    this.floorBlowout(cx, y, cz, ground, alive > 0 ? glassN / alive : 0);
    _v.set(cx, y, cz);
    this.ctx.events.emit('citydamage.crush', { position: _v, size: R, slab: j });
    // the camera feels every floor
    const cam = this.ctx.engine.camera.position;
    const dist = len3(cam.x - cx, cam.y - y, cam.z - cz);
    const reach = Math.max(60, lot.top * CITY.shakeReach);
    if (dist < reach) {
      try {
        this.ctx.cameraRig.shake(Math.min(0.5, 0.12 + lot.top / 400) * (1 - dist / reach), 0.35);
      } catch {
        /* rig */
      }
    }
  }

  /**
   * Z06: a floor slamming down blows its windows out of all four faces (GPU glass that rains on the street and glitters
   * there for a minute) with a spit of concrete grit, and the slam relaunches the glitter already lying around.
   */
  private floorBlowout(cx: number, y: number, cz: number, ground: number, glassFrac: number): void {
    const fx = this.ctx.fx;
    if (!fx.debris) return;
    const lot = this.lot;
    const cam = this.ctx.engine.camera.position;
    const dc = len3(cam.x - cx, cam.y - y, cam.z - cz);
    if (dc > 900) return;
    const q = Math.max(0.35, this.ctx.quality.current.particleScale) * (dc > 350 ? 0.5 : 1);
    const c = Math.cos(lot.yaw), s = Math.sin(lot.yaw);
    const gk = 0.35 + 0.65 * glassFrac;
    const o = _blow;
    for (let f = 0; f < 4; f++) {
      // faces: ±local x (normal (c, −s), length d) and ±local z (normal (s, c), length w)
      const sg = f & 1 ? -1 : 1;
      const xFace = f < 2;
      const nx = (xFace ? c : s) * sg, nz = (xFace ? -s : c) * sg;
      const half = (xFace ? lot.w : lot.d) * 0.5, side = xFace ? lot.d : lot.w;
      o.position.set(cx + nx * (half + 0.4), y + 1.2, cz + nz * (half + 0.4));
      o.velocity!.set(nx * 5, 0.5, nz * 5);
      o.radius = Math.min(18, side * 0.42);
      o.floorY = ground;
      o.kind = 'glass';
      o.count = Math.round(Math.min(260, side * 4.5) * gk * q);
      o.speed = 4;
      o.spread = 0.55;
      o.size = 0.13;
      o.color = undefined;
      fx.debris(o);
      o.kind = 'concrete';
      o.count = Math.round(Math.min(60, side * 0.9) * q);
      o.speed = 6;
      o.spread = 0.8;
      o.size = 0.45;
      o.color = lot.wall;
      fx.debris(o);
    }
    // the slam makes the glitter carpet below hop
    _v.set(cx, ground + 0.5, cz);
    fx.rearmDebris?.(_v, 0.9 * len2(lot.w, lot.d) + 20, 3 + 6 * Math.max(0, 1 - (y - ground) / 80));
  }

  private dropRoof(k: number, inStack: boolean): void {
    this.rState[k] = ST_GONE;
    this.host.roofs.hide(this.rSlot0 + k);
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const lot = this.lot;
    const o = this.ctx.origin.offset;
    const sp = this.spawnTmp;
    const yOff = inStack ? this.off : 0;
    sp.facade = undefined;
    sp.angular = undefined;
    sp.life = CITY.debrisLife;
    sp.hot = 0;
    sp.mass = undefined;
    if (this.rKind[k] === 0) {
      const r = lot.roofs[this.rIdx[k]];
      // the whole gable slides off as one piece (wedge debris: triangle across the ridge)
      sp.position.set(r.ax - o.x, r.y + yOff + r.h * 0.5, r.az - o.z);
      sp.quaternion!.setFromAxisAngle(_UP, r.yaw + Math.PI / 2);
      sp.half.set(r.d * 0.5, r.h * 0.5, r.w * 0.5);
      sp.look = 'brick';
      sp.color = r.color;
      sp.shape = 'wedge';
      sp.velocity = _v2.set((Math.random() - 0.5) * 4, 1.5, (Math.random() - 0.5) * 4);
    } else {
      const t = lot.tanks[this.rIdx[k]];
      sp.position.set(t.ax - o.x, t.y + yOff + t.h * 0.5, t.az - o.z);
      sp.quaternion!.identity();
      sp.half.set(t.r, t.h * 0.5, t.r);
      sp.look = 'metal';
      sp.color = t.color;
      sp.shape = 'cylinder';
      sp.velocity = _v2.set((Math.random() - 0.5) * 5, 2, (Math.random() - 0.5) * 5);
      sp.angular = _v.set((Math.random() - 0.5) * 3, 0, (Math.random() - 0.5) * 3);
    }
    try {
      dmg.debris.spawn(sp);
    } catch {
      /* pool */
    }
    sp.color = undefined;
    sp.look = 'facade';
    sp.shape = 'box';
  }

  /** Office paper drifting out of the dust (fx.debrisBurst paper). yRel above lot.y. */
  private paper(yRel: number, count: number): void {
    const fx = this.ctx.fx;
    if (!fx.debrisBurst) return;
    const lot = this.lot;
    const o = this.ctx.origin.offset;
    const a = Math.random() * 6.283;
    const r = 0.5 * Math.max(lot.w, lot.d);
    _v.set(lot.ax - o.x + Math.cos(a) * r, lot.y + yRel, lot.az - o.z + Math.sin(a) * r);
    _v2.set(Math.cos(a) * 3, 2.5, Math.sin(a) * 3);
    try {
      fx.debrisBurst({ position: _v, velocity: _v2, count, size: 0.32, kind: 'paper' });
    } catch {
      /* fx */
    }
  }

  // ─────────────────────────────── per frame ───────────────────────────────
  /** Interpolated stack transform → falling chunk + roof matrices, dying lights, paper. */
  frame(alpha: number, t: number, dt: number): void {
    if (this.hasStack) {
      this.writeStack(alpha);
      this.placeSubject();
    }
    if (this.lightsActive) this.updateLights(t);
    if (this.paperUntil > t) {
      this.paperT -= dt;
      if (this.paperT <= 0) {
        this.paperT = 0.7 + Math.random() * 0.4;
        this.paper(Math.max(4, this.crushY + 6 + Math.random() * 20), 24);
      }
    }
  }

  private blockFor(alpha: number): void {
    if (this.toppling) {
      this.extBlock(this.cm.root.position, this.bt);
      return;
    }
    const off = this.offPrev + (this.off - this.offPrev) * alpha;
    const th = this.thetaPrev + (this.theta - this.thetaPrev) * alpha;
    const R = this.R;
    if (th !== 0 && this.leanMax > 0) {
      // rotation about the horizontal axis perpendicular to the lean direction: axis = up × lean
      const ax = this.leanZ, az = -this.leanX;
      const c = Math.cos(th), s = Math.sin(th), t1 = 1 - c;
      // Rodrigues, axis (ax, 0, az)
      R[0] = c + ax * ax * t1;
      R[1] = az * s;
      R[2] = ax * az * t1;
      R[3] = -az * s;
      R[4] = c;
      R[5] = ax * s;
      R[6] = az * ax * t1;
      R[7] = -ax * s;
      R[8] = c + az * az * t1;
    } else {
      R[0] = 1;
      R[1] = 0;
      R[2] = 0;
      R[3] = 0;
      R[4] = 1;
      R[5] = 0;
      R[6] = 0;
      R[7] = 0;
      R[8] = 1;
    }
    this.blockOff = off;
    this.translationFor(this.cm.rootAbsX, this.cm.rootAbsZ, this.bt);
  }

  private blockOff = 0;
  private bt2 = new Float32Array(3);

  /** Block translation in a root-relative frame: pivot p = lot centre at the crush plane; t = p - R p + R (0, off, 0). */
  private translationFor(absX: number, absZ: number, out: Float32Array): void {
    const R = this.R, off = this.blockOff;
    const px = this.lot.ax - absX, py = this.lot.y + this.crushY, pz = this.lot.az - absZ;
    // R stored column-major: R[0..2] = column 0
    const rpx = R[0] * px + R[3] * py + R[6] * pz, rpy = R[1] * px + R[4] * py + R[7] * pz, rpz = R[2] * px + R[5] * py + R[8] * pz;
    out[0] = px - rpx + R[3] * off;
    out[1] = py - rpy + R[4] * off;
    out[2] = pz - rpz + R[5] * off;
  }

  /** Apply the current block transform to a LOCAL point (root position given). */
  private applyBlock(p: THREE.Vector3, root: THREE.Vector3): void {
    const R = this.R, T = this.bt;
    const x = p.x - root.x, y = p.y, z = p.z - root.z;
    p.set(R[0] * x + R[3] * y + R[6] * z + T[0] + root.x, R[1] * x + R[4] * y + R[7] * z + T[1], R[2] * x + R[5] * y + R[8] * z + T[2] + root.z);
  }

  private writeStack(alpha: number): void {
    this.blockFor(alpha);
    const R = this.R, T = this.bt;
    const cm = this.cm;
    const M = cm.M, B = this.base;
    let lo = 0x7fffffff, hi = -1;
    for (let i = 0; i < this.n; i++) {
      if (this.state[i] !== ST_ALIVE || this.slabState[this.slab[i]] !== SL_STACK) continue;
      const slot = this.slot0 + i;
      mulBlock(R, T, B, i * 16, M, slot * 16);
      if (slot < lo) lo = slot;
      if (slot > hi) hi = slot;
    }
    if (hi >= 0) cm.markRange(A_MAT, lo, hi);
    const rm = this.host.roofs;
    if (this.nR > 0) {
      const main = this.host.chunks;
      let T2 = T;
      if (main !== this.cm) {
        if (this.toppling) this.extBlock(main.root.position, this.bt2);
        else this.translationFor(main.rootAbsX, main.rootAbsZ, this.bt2);
        T2 = this.bt2;
      }
      for (let k = 0; k < this.nR; k++) {
        if (this.rState[k] !== ST_ALIVE || this.slabState[this.rSlab[k]] !== SL_STACK) continue;
        const slot = this.rSlot0 + k;
        mulBlock(R, T2, this.rBase, k * 16, rm.M, slot * 16);
        rm.mark(slot);
      }
    }
  }

  private updateLights(t: number): void {
    const cm = this.cm;
    const ns = this.lot.nSlabs;
    const fl = CITY.lights.flicker;
    let any = false;
    let changed = false;
    for (let j = 0; j < ns; j++) {
      const die = this.slabDie[j];
      let lv: number;
      if (t < die - fl) {
        lv = 1;
        any = true;
      } else if (t < die) {
        // flicker: brown-out surges, then dark
        const k = Math.floor(t * 17 + j * 3.7);
        const hsh = Math.abs(Math.sin(k * 12.9898 + j * 78.233) * 43758.5453) % 1;
        lv = hsh > 0.55 ? 1.5 : hsh > 0.3 ? 0.35 : 0;
        any = true;
      } else lv = 0;
      if (lv !== this.slabLight[j]) {
        this.slabLight[j] = lv;
        changed = true;
      }
    }
    if (changed) {
      const secs = this.lot.secs;
      for (let i = 0; i < this.n; i++) {
        if (this.state[i] !== ST_ALIVE) continue;
        const lit = secs[this.sec[i]].lit * this.slabLight[this.slab[i]];
        const o4 = (this.slot0 + i) * 4;
        cm.EX[o4 + 1] = lit;
        cm.PA[o4 + 3] = lit; // the rooms behind the holes go dark with the windows
      }
      const hi = this.slot0 + Math.max(0, this.n - 1);
      cm.markRange(A_EXTRA, this.slot0, hi);
      cm.markRange(A_PARENT, this.slot0, hi);
    }
    if (!any) this.lightsActive = false;
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────
  /** Every chunk / roof slot back to the meshes, colliders and body removed. */
  release(): void {
    const cm = this.cm;
    if (this.slot0 >= 0) cm.free(this.slot0);
    if (this.rSlot0 >= 0) this.host.roofs.free(this.rSlot0);
    for (let L = 0; L < this.nL; L++) this.clearColliders(L);
    if (this.body) this.ctx.physics.removeBody(this.body);
    this.body = null;
    this.slot0 = -1;
    this.rSlot0 = -1;
    this.n = 0;
    this.nL = 0;
    this.nR = 0;
    this.collapsing = false;
    this.hasStack = false;
    this.lightsActive = false;
    this.paperUntil = 0;
    this.toppling = false;
    this.gen++;
  }

  /** Re-base of the chunk mesh: root-relative matrices move by (dx, dz) (the root went back to 0). */
  rebaseChunks(dx: number, dz: number): void {
    const cm = this.cm;
    for (let i = 0; i < this.n; i++) {
      this.base[i * 16 + 12] += dx;
      this.base[i * 16 + 14] += dz;
      if (this.state[i] === ST_ALIVE) {
        const o = (this.slot0 + i) * 16;
        cm.M[o + 12] += dx;
        cm.M[o + 14] += dz;
      }
    }
    if (this.n > 0) cm.markRange(A_MAT, this.slot0, this.slot0 + this.n - 1);
  }

  /** Re-base of the roof mesh (it shares the main chunk mesh's frame). */
  rebaseRoofs(dx: number, dz: number): void {
    const rm = this.host.roofs;
    for (let k = 0; k < this.nR; k++) {
      this.rBase[k * 16 + 12] += dx;
      this.rBase[k * 16 + 14] += dz;
      if (this.rState[k] === ST_ALIVE) {
        const o = (this.rSlot0 + k) * 16;
        rm.M[o + 12] += dx;
        rm.M[o + 14] += dz;
        rm.mark(this.rSlot0 + k);
      }
    }
  }

  // ─────────────────────────────── D03 topple hand-off ───────────────────────────────
  /** R / translation (root-relative, root at LOCAL rp) of the external block transform. */
  private extBlock(rp: THREE.Vector3, out: Float32Array): void {
    _m.makeRotationFromQuaternion(this.extQ);
    const e = _m.elements, R = this.R;
    R[0] = e[0];
    R[1] = e[1];
    R[2] = e[2];
    R[3] = e[4];
    R[4] = e[5];
    R[5] = e[6];
    R[6] = e[8];
    R[7] = e[9];
    R[8] = e[10];
    // root-relative: X'rr = R (Xrr + rp) + T − rp
    const x = rp.x, y = rp.y, z = rp.z;
    out[0] = R[0] * x + R[3] * y + R[6] * z + this.extT.x - x;
    out[1] = R[1] * x + R[4] * y + R[7] * z + this.extT.y - y;
    out[2] = R[2] * x + R[5] * y + R[8] * z + this.extT.z - z;
  }

  /** D03 drives the stack: this frame's LOCAL block transform. */
  setExternalBlock(Q: THREE.Quaternion, T: THREE.Vector3): void {
    this.extQ.copy(Q);
    this.extT.copy(T);
  }

  /**
   * Balance of slab k (LOCAL): support centroid of its intact structural chunks, mass centroid of everything intact
   * from slab k up (volume-weighted). n = support chunks left.
   */
  balance(k: number, out: { sx: number; sz: number; cx: number; cy: number; cz: number; n: number }): void {
    let sw = 0, sx = 0, sz = 0, mw = 0, cx = 0, cy = 0, cz = 0, n = 0;
    for (let i = 0; i < this.n; i++) {
      if (this.state[i] !== ST_ALIVE) continue;
      const j = this.slab[i];
      if (j < k || this.slabState[j] !== SL_STAND) continue;
      this.centre(i, _v);
      const m = this.sx[i] * this.sy[i] * this.sz[i];
      mw += m;
      cx += _v.x * m;
      cy += _v.y * m;
      cz += _v.z * m;
      if (j === k && this.kind[i] !== K_ATTACH) {
        sw += m;
        sx += _v.x * m;
        sz += _v.z * m;
        n++;
      }
    }
    out.n = n;
    out.sx = sw > 0 ? sx / sw : 0;
    out.sz = sw > 0 ? sz / sw : 0;
    out.cx = mw > 0 ? cx / mw : 0;
    out.cy = mw > 0 ? cy / mw : 0;
    out.cz = mw > 0 ? cz / mw : 0;
  }

  /**
   * Lot-frame boxes of the structural layers from slab k up, ≤ max consecutive slab groups: per box
   * [x0, x1, y0, y1, z0, z1] (x/z in the lot frame, y LOCAL). Returns the count.
   */
  stackBoxes(k: number, max: number, out: Float64Array): number {
    const lot = this.lot;
    const ns = lot.nSlabs;
    let top = -1;
    for (let j = k; j < ns; j++) if (this.slabState[j] === SL_STAND || this.slabState[j] === SL_STACK) top = j;
    if (top < k) return 0;
    const span = top - k + 1;
    const nb = Math.max(1, Math.min(max, span));
    let n = 0;
    for (let g = 0; g < nb; g++) {
      const j0 = k + Math.floor((g * span) / nb), j1 = k + Math.floor(((g + 1) * span) / nb) - 1;
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (let L = 0; L < this.nL; L++) {
        const j = this.lSlab[L];
        if (j < j0 || j > j1) continue;
        const s = lot.secs[this.lSec[L]];
        if (!s.structural) continue;
        const dx = s.ax - lot.ax, dz = s.az - lot.az;
        const lx = lot.cos * dx - lot.sin * dz, lz = lot.sin * dx + lot.cos * dz;
        const dy = s.yaw - lot.yaw;
        const c = Math.abs(Math.cos(dy)), sn = Math.abs(Math.sin(dy));
        const hx = c * s.w * 0.5 + sn * s.d * 0.5, hz = sn * s.w * 0.5 + c * s.d * 0.5;
        x0 = Math.min(x0, lx - hx);
        x1 = Math.max(x1, lx + hx);
        z0 = Math.min(z0, lz - hz);
        z1 = Math.max(z1, lz + hz);
        y0 = Math.min(y0, s.y + this.lY[L]);
        y1 = Math.max(y1, s.y + this.lY[L] + this.lH[L]);
      }
      if (!Number.isFinite(x0)) continue;
      const o = n * 6;
      out[o] = x0;
      out[o + 1] = x1;
      out[o + 2] = y0;
      out[o + 3] = y1;
      out[o + 4] = z0;
      out[o + 5] = z1;
      n++;
    }
    return n;
  }

  /** Slab k fails unbalanced and D03 fells it: slab k (what is left of it) and everything above become one block. */
  startTopple(k: number, t: number): void {
    const lot = this.lot;
    const ns = lot.nSlabs;
    k = Math.max(0, Math.min(ns - 1, k));
    this.toppling = true;
    this.collapsing = true;
    this.colT = 0;
    this.vel = 0;
    this.off = this.offPrev = 0;
    this.theta = this.thetaPrev = 0;
    this.leanX = this.leanZ = this.leanMax = 0;
    this.unbalanced = true;
    this.extQ.identity();
    this.extT.set(0, 0, 0);
    this.lastCrush = -1;
    this.stumpTop = k - 1;
    this.stackBottom = k;
    let top = k - 1;
    for (let j = k; j < ns; j++) {
      if (this.slabState[j] !== SL_STAND) continue;
      this.slabState[j] = SL_STACK;
      top = j;
    }
    this.stackTop = Math.max(k, top);
    this.hasStack = top >= k;
    for (let L = 0; L < this.nL; L++) if (this.slabState[this.lSlab[L]] !== SL_STAND) this.clearColliders(L);
    const step = CITY.lights.step;
    for (let j = 0; j < ns; j++) this.slabDie[j] = t + 0.4 + (ns - 1 - j) * step + CITY.lights.flicker;
    this.lightsActive = true;
    if (lot.top >= CITY.paperMinH) {
      this.paperUntil = t + CITY.paperTime;
      this.paperT = 0;
      this.paper(lot.slabY[k] + (lot.top - lot.slabY[k]) * 0.5, 80);
    }
    this.blockFor(1);
  }

  /** D03 (cancel): the fall stopped without landing (restore, release): the stack is just gone. */
  cancelTopple(): void {
    if (!this.toppling) return;
    for (let i = 0; i < this.n; i++) {
      if (this.state[i] !== ST_ALIVE || this.slabState[this.slab[i]] !== SL_STACK) continue;
      this.state[i] = ST_GONE;
      this.cm.hide(this.slot0 + i);
    }
    for (let k = 0; k < this.nR; k++) if (this.rState[k] === ST_ALIVE && this.slabState[this.rSlab[k]] === SL_STACK) {
      this.rState[k] = ST_GONE;
      this.host.roofs.hide(this.rSlot0 + k);
    }
    for (let j = 0; j < this.lot.nSlabs; j++) if (this.slabState[j] === SL_STACK) this.slabState[j] = SL_GONE;
    this.toppling = false;
    this.collapsing = false;
    this.hasStack = false;
  }

  /**
   * D03: the toppled block hit the ground: every stack chunk goes, up to `maxPieces` of them fly on as facade debris
   * (velocity: along dir at up to `speed`, a hop up, spread), then the host counts it (ruin when no stump is left).
   */
  shatterTopple(dirX: number, dirZ: number, speed: number, maxPieces: number): void {
    if (!this.toppling) return;
    this.blockFor(1); // pieces leave from where the block is now
    const dmg = this.ctx.damage;
    let alive = 0;
    for (let i = 0; i < this.n; i++) if (this.state[i] === ST_ALIVE && this.slabState[this.slab[i]] === SL_STACK) alive++;
    const want = Math.min(alive, Math.max(0, maxPieces));
    const rnd = outcomeRng('city.shatter', Math.round(this.lot.ax), Math.round(this.lot.az)); // FR-0027
    let spawned = 0;
    for (let i = 0; i < this.n; i++) {
      if (this.state[i] !== ST_ALIVE || this.slabState[this.slab[i]] !== SL_STACK) continue;
      if (dmg && spawned < want && this.kind[i] !== K_CORE && rnd() < (want - spawned) / Math.max(1, alive)) {
        const k = 0.2 + rnd() * 0.45;
        this.spawnBlockPiece(i, dirX * speed * k + (rnd() - 0.5) * 6, 2 + rnd() * 5, dirZ * speed * k + (rnd() - 0.5) * 6);
        spawned++;
      }
      alive--;
      this.state[i] = ST_GONE;
      this.cm.hide(this.slot0 + i);
    }
    for (let k = 0; k < this.nR; k++) if (this.rState[k] === ST_ALIVE && this.slabState[this.rSlab[k]] === SL_STACK) {
      this.rState[k] = ST_GONE;
      this.host.roofs.hide(this.rSlot0 + k);
    }
    for (let j = 0; j < this.lot.nSlabs; j++) if (this.slabState[j] === SL_STACK) {
      this.slabState[j] = SL_GONE;
      this.perimA[j] = 0;
      this.coreA[j] = 0;
    }
    this.toppling = false;
    this.collapsing = false;
    this.hasStack = false;
    this.host.toppleDown(this);
  }

  /** A stack chunk as facade debris where the block holds it now (block-transformed pose). */
  private spawnBlockPiece(i: number, vx: number, vy: number, vz: number): void {
    const dmg = this.ctx.damage;
    if (!dmg) return;
    const s = this.lot.secs[this.sec[i]];
    const sp = this.spawnTmp;
    this.centre(i, sp.position);
    sp.quaternion!.setFromAxisAngle(_UP, s.yaw).premultiply(this.extQ);
    const K = 0.47;
    const sx = this.sx[i], sy = this.sy[i], sz = this.sz[i];
    sp.half.set(sx * K, sy * K, sz * K);
    sp.look = 'facade';
    sp.shape = 'box';
    sp.velocity = _v2.set(vx, vy, vz);
    sp.angular = undefined;
    sp.life = CITY.debrisLife;
    sp.hot = 0;
    sp.mass = undefined;
    sp.collide = undefined;
    sp.settle = undefined;
    const f = this.facadeTmp;
    f.style = s.style;
    f.seed = s.seed;
    f.floorH = s.floorH;
    f.baseOff = s.baseOff;
    f.groundH = s.groundH;
    f.lit = 0;
    f.color = s.color;
    f.accent = s.accent;
    f.parent.set(s.w, s.h, s.d);
    f.offset.set(this.px[i] - sx * K + s.w / 2, this.py[i] + sy * (0.5 - K), this.pz[i] - sz * K + s.d / 2);
    sp.facade = f;
    try {
      dmg.debris.spawn(sp);
    } catch (err) {
      reportError('[citydamage] topple debris failed', err);
    }
  }

  /**
   * D03 command: blow out the half of slab k facing (dx, dz) (perimeter bays + its core) so it fails toward that
   * side. Debris + collider rebuild now; returns the chunks broken.
   */
  cutSide(k: number, dx: number, dz: number): number {
    const lot = this.lot;
    const o = this.ctx.origin.offset;
    const cx = lot.ax - o.x, cz = lot.az - o.z;
    this.dbN = 0;
    this.pkN = 0;
    let n = 0;
    for (let i = 0; i < this.n; i++) {
      if (this.state[i] !== ST_ALIVE || this.slab[i] !== k || this.slabState[k] !== SL_STAND) continue;
      this.centre(i, _v);
      const proj = (_v.x - cx) * dx + (_v.z - cz) * dz;
      if (proj < -1 && this.kind[i] !== K_CORE) continue;
      this.breakChunk(i, dx * 7, 2, dz * 7, 0.6);
      n++;
    }
    if (n) {
      this.flushPhysics();
      this.supportDirty = true;
    }
    return n;
  }

  /** Any intact standing chunk within r of LOCAL p (D03 sweeps: is there still something to hit here?). */
  solidNear(p: THREE.Vector3, r: number): boolean {
    for (let i = 0; i < this.n; i++) {
      if (this.state[i] !== ST_ALIVE || this.slabState[this.slab[i]] !== SL_STAND) continue;
      this.centre(i, _v);
      const h = 0.5 * len3(this.sx[i], this.sy[i], this.sz[i]);
      if (len3(_v.x - p.x, _v.y - p.y, _v.z - p.z) - h < r) return true;
    }
    return false;
  }

  /** Alive structural chunks (stats / restore checks). */
  get aliveChunks(): number {
    let n = 0;
    for (let i = 0; i < this.n; i++) if (this.state[i] === ST_ALIVE) n++;
    return n;
  }
}

const _m = new THREE.Matrix4();
const _c = new THREE.Color();

/** out[oo..] = [R | T] × B[ob..] (B affine, column-major; R column-major 3×3). */
function mulBlock(R: Float32Array, T: Float32Array, B: Float32Array, ob: number, out: Float32Array, oo: number): void {
  for (let c = 0; c < 3; c++) {
    const bx = B[ob + c * 4], by = B[ob + c * 4 + 1], bz = B[ob + c * 4 + 2];
    out[oo + c * 4] = R[0] * bx + R[3] * by + R[6] * bz;
    out[oo + c * 4 + 1] = R[1] * bx + R[4] * by + R[7] * bz;
    out[oo + c * 4 + 2] = R[2] * bx + R[5] * by + R[8] * bz;
    out[oo + c * 4 + 3] = 0;
  }
  const tx = B[ob + 12], ty = B[ob + 13], tz = B[ob + 14];
  out[oo + 12] = R[0] * tx + R[3] * ty + R[6] * tz + T[0];
  out[oo + 13] = R[1] * tx + R[4] * ty + R[7] * tz + T[1];
  out[oo + 14] = R[2] * tx + R[5] * ty + R[8] * tz + T[2];
  out[oo + 15] = 1;
}

/** D01 material resist (× per kind), read at use time (must match DamageSystem.resistOf). */
export function resistOf(material: DamageMaterial, kind: string): number {
  const m = (DAMAGE.resist as Record<string, Record<string, number>>)[material];
  const v = m ? m[kind] : undefined;
  return v === undefined ? 1 : v;
}
