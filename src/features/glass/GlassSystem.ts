import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { FeatureSystem } from '../../game/features';
import type { DamageInput } from '../damage/types';
import type { SectionLike } from '../citydamage/types';
import { warmMaterials } from '../../core/warm';
import { GLASS } from './config';
import { HoleMesh } from './HoleMesh';
import { PaneMesh } from './PaneMesh';
import { TimedQueue } from './TimedQueue';
import type { DebrisOpts } from '../../fx/GpuDebris';
import { FACE_YAW, FaceLayout, K_PANE, K_SHOP, faceRectDist, fromFace, toFace, type SecGeom } from './WindowMath';
import type { GlassPaneGroup, GlassStats, IGlass, PaneDef, ShatterOpts } from './types';
import { glassCommand } from './agent';

/**
 * D06 · Glass everywhere. Windows of every D02-registered facade box (`cityDamage.forEachSection`) break under
 * overpressure (a sphere racing out at the speed of sound), impacts, bullets, beams and quakes. Scheduling is two-level
 * and allocation-free: a shatter event queues the FACES it reaches (time = when the front touches the face); when a face
 * is due its windows are enumerated (only the cells inside the sphere, `WindowMath` = the shader's layout) and queued
 * at their own d / 340 m/s. A broken window = one hole instance (`HoleMesh`, 1 draw), fx shards, a D01 glass wedge every
 * 8th, rate-limited `glassBreak` (audio + fx), and on curtain walls a glass waterfall. State: a per-section bitset.
 * Positions in the queues are ABSOLUTE (no origin-shift handler needed); mesh roots are top-level (core shifts them).
 */

// face queue record (ABSOLUTE positions)
const F_T = 0, F_LOT = 1, F_SEC = 2, F_FACE = 3, F_AX = 4, F_AZ = 5, F_Y = 6, F_W = 7, F_H = 8, F_D = 9, F_YAW = 10,
  F_ST = 11, F_FH = 12, F_BO = 13, F_GH = 14, F_LIT = 15, F_SEED = 16, F_CX = 17, F_CY = 18, F_CZ = 19, F_R = 20,
  F_CH = 21, F_FO = 22, F_SP = 23, F_T0 = 24, F_EV = 25;
const F_STRIDE = 26;
// window queue record
const W_T = 0, W_X = 1, W_Y = 2, W_Z = 3, W_YAW = 4, W_W = 5, W_H = 6, W_SEED = 7, W_LIT = 8, W_KIND = 9, W_LOT = 10,
  W_SEC = 11, W_WIN = 12, W_FACE = 13, W_FW = 14, W_BASE = 15, W_FX = 16, W_FZ = 17, W_TOP = 18;
const W_STRIDE = 19;

const MAX_CAP = 4096;
const LOT_SHIFT = 4294967296;

interface LotRec { secs: (Uint8Array | null)[]; ax: number; az: number }

interface PaneGroup {
  id: number; panes: PaneDef[]; tint: number; render: boolean; onBreak?: (i: number) => void;
  /** ABSOLUTE centres (x, y, z) + normal + up, per pane. */
  abs: Float64Array; broken: Uint8Array; nBroken: number; slot0: number; alive: boolean; r: number; cx: number; cy: number; cz: number;
}

interface Waterfall { t: number; x: number; z: number; base: number; top: number; w: number; yaw: number; nx: number; nz: number; acc: number; on: boolean }
interface Tracker { lot: number; sec: number; face: number; n: number; t0: number; poured: boolean; top: number; last: number }

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _pour: DebrisOpts = { position: new THREE.Vector3(), velocity: new THREE.Vector3(), count: 6, speed: 1.2, spread: 1, size: 0.12, kind: 'glass', radius: 0.5 };
const _half = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _ang = new THREE.Vector3();
const _soundPos = new THREE.Vector3();
const _rect = new Float64Array(5);
const _fc = new Float64Array(3);
const _lc = new Float64Array(3);
const _cam = new THREE.Vector3();

function hash3(a: number, b: number, c: number): number {
  let h = Math.imul((a | 0) ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((b | 0) + 0x632be5ab, 0xc2b2ae35) ^ Math.imul((c | 0) + 0x27d4eb2f, 0x165667b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

export class GlassSystem implements FeatureSystem, IGlass {
  readonly name = 'glass';
  private holes: HoleMesh | null = null;
  private paneMesh: PaneMesh | null = null;
  private readonly faces = new TimedQueue(8192, F_STRIDE);
  private readonly wins = new TimedQueue(16384, W_STRIDE);
  private readonly setIdx = new Map<string, number>();
  private readonly lots = new Map<number, LotRec>();
  private readonly liveLots = new Set<number>();
  private readonly L = new FaceLayout();
  private readonly Lc = new FaceLayout();
  private readonly sec: SecGeom & { seed: number; lit: number } = { w: 1, h: 1, d: 1, style: 0, floorH: 3, baseOff: 0, groundH: 0, seed: 0, lit: 0 };
  private readonly faceOff = new Int32Array(5);
  // overlay slot bookkeeping
  private readonly slotLot = new Float64Array(MAX_CAP).fill(-1);
  private readonly slotSec = new Int32Array(MAX_CAP);
  private readonly slotWin = new Int32Array(MAX_CAP);
  private readonly slotAx = new Float64Array(MAX_CAP);
  private readonly slotAz = new Float64Array(MAX_CAP);
  private readonly slotT = new Float64Array(MAX_CAP);
  private readonly freeSlots = new Int32Array(MAX_CAP);
  private nFreeSlots = 0;
  private readonly scoreTmp = new Float64Array(MAX_CAP);
  private readonly idxTmp = new Int32Array(MAX_CAP);
  private overlays = 0;
  private time = 0;
  private evSeq = 1;
  // current event (shatterSphere → forEachSection callback) / current face (popFace → forCells callback)
  private cx = 0; private cy = 0; private cz = 0; private cR = 0; private cChance = 1; private cFalloff = 0; private cSpeed = 340;
  private cMinH = 0; private cEst = 0; private cEv = 0;
  private fSlot = -1; private fUc = 0; private fVc = 0; private fPd = 0; private fFace = 0; private fRec: LotRec | null = null;
  private fSecIdx = 0; private fLot = 0; private fAx = 0; private fAz = 0; private fY = 0; private fCos = 1; private fSin = 0;
  // per-frame
  private bursts = 0;
  private brokenFrame = 0;
  private brokenLast = 0;
  private soundT = 0;
  private soundD = Infinity;
  private physN = 0;
  private broken = 0;
  private dropped = 0;
  // panes
  private readonly groups: PaneGroup[] = [];
  private groupSeq = 0;
  private paneCount = 0;
  // waterfalls
  private readonly falls: Waterfall[] = [];
  private readonly trackers: Tracker[] = [];
  private nFalls = 0;
  private readonly offs: (() => void)[] = [];
  private ready = false;
  private readonly statsObj: GlassStats = { broken: 0, overlays: 0, panes: 0, waterfalls: 0, pending: 0, faces: 0 };
  private readonly fallPos = new THREE.Vector3();

  constructor(readonly ctx: GameContext) {
    for (let i = 0; i < 4; i++) this.falls.push({ t: 0, x: 0, z: 0, base: 0, top: 0, w: 0, yaw: 0, nx: 0, nz: 0, acc: 0, on: false });
    for (let i = 0; i < 12; i++) this.trackers.push({ lot: -1, sec: 0, face: 0, n: 0, t0: -9, poured: false, top: 0, last: -9 });
    // meshes exist from create() on: other features may registerPanes in their own init
    this.holes = new HoleMesh(MAX_CAP);
    this.paneMesh = new PaneMesh(1024);
  }

  init(): void {
    const ctx = this.ctx;
    if (!this.holes || !this.paneMesh) return;
    ctx.engine.scene.add(this.holes.mesh);
    ctx.engine.scene.add(this.paneMesh.mesh);
    warmMaterials(ctx, [
      { material: this.holes.material, instanced: true, geometry: this.holes.mesh.geometry },
      { material: this.paneMesh.material, instanced: 'color', geometry: this.paneMesh.mesh.geometry },
    ]);
    this.offs.push(
      ctx.events.on('damage.hit', (e) => this.onHit(e.input)),
      ctx.events.on('damage.restored', (e) => (e.near ? this.restoreNear(e.near, e.radius ?? 100) : this.restore())),
      ctx.events.on('citydamage.activated', (e) => this.onActivated(e.set, e.lot)),
      ctx.events.on('qualityChanged', () => this.applyCap()),
    );
    this.ready = true;
  }

  // ───────────────────────── public API ─────────────────────────

  get stats(): GlassStats {
    const s = this.statsObj;
    s.broken = this.broken;
    s.overlays = this.overlays;
    s.panes = this.paneCount;
    s.waterfalls = this.nFalls;
    s.pending = this.wins.n;
    s.faces = this.faces.n;
    return s;
  }

  shatterSphere(center: THREE.Vector3, radius: number, o?: ShatterOpts): number {
    if (!this.ready || !(radius > 0) || !Number.isFinite(center.x)) return 0;
    const off = this.ctx.origin.offset;
    this.cx = center.x + off.x;
    this.cy = center.y;
    this.cz = center.z + off.z;
    this.cR = Math.min(radius, 6000);
    this.cChance = o?.chance ?? 1;
    this.cFalloff = o?.falloff === 'none' ? 0 : 1;
    this.cSpeed = o?.speed ?? GLASS.sound;
    this.cMinH = o?.minHeight ?? 0;
    this.cEst = 0;
    this.cEv = this.evSeq++;
    const cd = this.ctx.cityDamage;
    if (cd) cd.forEachSection(center, this.cR, this.onSection);
    this.panesInSphere();
    return Math.round(this.cEst);
  }

  shatterAt(point: THREE.Vector3, radius: number): number {
    return this.shatterSphere(point, Math.max(0.2, radius), { speed: Infinity, falloff: 'none', chance: 1 });
  }

  shardBurst(position: THREE.Vector3, size: number, tint: number, velocity?: THREE.Vector3): void {
    const ctx = this.ctx;
    const s = Math.max(0.2, size);
    ctx.damage?.debris.burst(position, { count: Math.min(14, 3 + Math.round(s * 3)), size: Math.min(1.6, 0.25 + s * 0.3), look: 'crystal', color: tint, velocity, speed: 5 + s * 2 });
    ctx.fx.glassShards(position, Math.min(80, 16 + Math.round(s * 10)));
    this.considerSound(position);
  }

  registerPanes(o: { panes: PaneDef[]; tint: number; render?: boolean; onBreak?(i: number): void; owner?: string }): GlassPaneGroup {
    const off = this.ctx.origin.offset;
    const n = o.panes.length;
    const abs = new Float64Array(n * 9);
    let cx = 0, cy = 0, cz = 0;
    for (let i = 0; i < n; i++) {
      const p = o.panes[i];
      abs[i * 9] = p.center.x + off.x; abs[i * 9 + 1] = p.center.y; abs[i * 9 + 2] = p.center.z + off.z;
      abs[i * 9 + 3] = p.normal.x; abs[i * 9 + 4] = p.normal.y; abs[i * 9 + 5] = p.normal.z;
      abs[i * 9 + 6] = p.up.x; abs[i * 9 + 7] = p.up.y; abs[i * 9 + 8] = p.up.z;
      cx += abs[i * 9]; cy += abs[i * 9 + 1]; cz += abs[i * 9 + 2];
    }
    if (n > 0) { cx /= n; cy /= n; cz /= n; }
    let r = 0;
    for (let i = 0; i < n; i++) {
      const p = o.panes[i];
      const d = Math.sqrt((abs[i * 9] - cx) ** 2 + (abs[i * 9 + 1] - cy) ** 2 + (abs[i * 9 + 2] - cz) ** 2) + 0.5 * Math.sqrt(p.w * p.w + p.h * p.h);
      if (d > r) r = d;
    }
    const g: PaneGroup = {
      id: this.groupSeq++, panes: o.panes, tint: o.tint, render: !!o.render, onBreak: o.onBreak, abs, broken: new Uint8Array(n), nBroken: 0,
      slot0: -1, alive: true, r, cx, cy, cz,
    };
    if (g.render && this.paneMesh) {
      g.slot0 = this.paneMesh.reserve(n);
      if (g.slot0 >= 0) for (let i = 0; i < n; i++) this.drawPane(g, i);
    }
    this.groups.push(g);
    this.paneCount += n;
    const self = this;
    return {
      get broken() { return g.nBroken; },
      restore: () => self.restoreGroup(g),
      unregister: () => {
        if (!g.alive) return;
        g.alive = false;
        if (g.slot0 >= 0) self.paneMesh?.release(g.slot0, n);
        const i = self.groups.indexOf(g);
        if (i >= 0) self.groups.splice(i, 1);
        self.paneCount -= n;
      },
    };
  }

  restore(): void {
    this.faces.clear();
    this.wins.clear();
    this.lots.clear();
    this.liveLots.clear();
    this.clearOverlays();
    for (const g of this.groups) this.restoreGroup(g);
    for (const f of this.falls) f.on = false;
    for (const t of this.trackers) t.lot = -1;
    this.nFalls = 0;
  }

  command(args: string[]): string {
    return glassCommand(this.ctx, this, args);
  }

  // ───────────────────────── damage rules ─────────────────────────

  private onHit(i: Readonly<DamageInput>): void {
    const p = i.position;
    if (!p) return;
    switch (i.kind) {
      case 'explosion':
        this.shatterSphere(p, Math.max(2, i.radius * GLASS.blastK), { source: i.source });
        break;
      case 'impact':
        this.shatterAt(p, Math.max(GLASS.impactR, Math.min(8, i.radius * 0.6)));
        break;
      case 'bullet':
        this.shatterAt(p, GLASS.impactR);
        break;
      case 'crush':
        this.shatterSphere(p, Math.max(3, Math.min(60, i.radius)), { speed: 80, falloff: 'none', chance: 0.85 });
        break;
      case 'fire':
        if (Math.random() < 0.3) this.shatterSphere(p, Math.min(30, i.radius), { speed: Infinity, falloff: 'none', chance: 0.06 });
        break;
      case 'shake':
        this.shatterSphere(p, Math.min(1500, i.radius), { falloff: 'none', chance: GLASS.quakeChance, minHeight: GLASS.quakeMinH, speed: 900 });
        break;
      case 'beam': {
        const d = i.dir;
        const len = Math.min(600, i.length ?? 0);
        if (!d || len <= 0) {
          this.shatterAt(p, GLASS.beamR + i.radius);
          break;
        }
        const r = GLASS.beamR + Math.min(6, i.radius);
        const step = Math.max(2, r * 1.5, len / 16);
        for (let s = 0, k = 0; s <= len && k < 17; s += step, k++) {
          _v2.copy(p).addScaledVector(d, s);
          this.shatterSphere(_v2, r, { speed: Infinity, falloff: 'none', chance: 1 });
        }
        break;
      }
      default:
        break;
    }
  }

  // ───────────────────────── scheduling ─────────────────────────

  private lotKey(set: string, lotId: number): number {
    let s = this.setIdx.get(set);
    if (s === undefined) this.setIdx.set(set, (s = this.setIdx.size));
    return s * LOT_SHIFT + ((lotId | 0) + 2147483648);
  }

  /** forEachSection callback (bound once): queue every face of the section the sphere reaches. */
  private readonly onSection = (set: string, lotId: number, s: SectionLike, i: number, live: boolean): void => {
    if (live) return;
    const st = Math.round(s.style);
    if (!(st === 0 || st === 1 || st === 2 || st === 3 || st === 7 || st === 9 || st === 10) || s.h < 1.8) return;
    if (this.cMinH > 0 && s.baseOff + s.h < this.cMinH) return;
    const key = this.lotKey(set, lotId);
    if (this.liveLots.size > 0) this.liveLots.delete(key); // standing again (D02 / D01 auto-restore)
    const off = this.ctx.origin.offset;
    const dx = this.cx - off.x - s.cx, dz = this.cz - off.z - s.cz;
    const c = Math.cos(s.yaw), sn = Math.sin(s.yaw);
    const lx = dx * c - dz * sn, lz = dx * sn + dz * c, ly = this.cy - s.y;
    const R = this.cR;
    for (let f = 0; f < 4; f++) {
      const L = this.L.set(s, f);
      if (L.kind < 0 || L.count === 0) continue;
      toFace(f, s, lx, ly, lz, _fc);
      const pd = _fc[2];
      if (pd > R || pd < -R) continue;
      const rd = faceRectDist(L, _fc[0], _fc[1]);
      const dmin = Math.sqrt(pd * pd + rd * rd);
      if (dmin > R) continue;
      const rp = Math.sqrt(R * R - pd * pd);
      this.cEst += L.estimate(_fc[0], _fc[1], rp) * this.cChance * (this.cFalloff ? 0.5 : 1);
      const slot = this.faces.n >= GLASS.maxPendingFaces ? -1 : this.faces.alloc();
      if (slot < 0) {
        this.dropped++;
        return;
      }
      const D = this.faces.data, o = slot * F_STRIDE;
      D[o + F_T] = this.time + (Number.isFinite(this.cSpeed) ? dmin / Math.max(1, this.cSpeed) : 0);
      D[o + F_LOT] = key; D[o + F_SEC] = i; D[o + F_FACE] = f;
      D[o + F_AX] = s.cx + off.x; D[o + F_AZ] = s.cz + off.z; D[o + F_Y] = s.y;
      D[o + F_W] = s.w; D[o + F_H] = s.h; D[o + F_D] = s.d; D[o + F_YAW] = s.yaw; D[o + F_ST] = st;
      D[o + F_FH] = s.floorH; D[o + F_BO] = s.baseOff; D[o + F_GH] = s.groundH; D[o + F_LIT] = s.lit; D[o + F_SEED] = s.seed;
      D[o + F_CX] = this.cx; D[o + F_CY] = this.cy; D[o + F_CZ] = this.cz; D[o + F_R] = R; D[o + F_CH] = this.cChance;
      D[o + F_FO] = this.cFalloff; D[o + F_SP] = this.cSpeed; D[o + F_T0] = this.time; D[o + F_EV] = this.cEv;
      this.faces.push(slot);
    }
  };

  /** A due face: enumerate its windows inside the sphere and queue each at its own time. */
  private popFace(slot: number): void {
    const D = this.faces.data, o = slot * F_STRIDE;
    const lot = D[o + F_LOT];
    if (this.liveLots.has(lot)) return;
    const s = this.sec;
    s.w = D[o + F_W]; s.h = D[o + F_H]; s.d = D[o + F_D]; s.style = D[o + F_ST]; s.floorH = D[o + F_FH];
    s.baseOff = D[o + F_BO]; s.groundH = D[o + F_GH]; s.seed = D[o + F_SEED]; s.lit = D[o + F_LIT];
    const f = D[o + F_FACE];
    const L = this.L.set(s, f);
    if (L.kind < 0 || L.count === 0) return;
    // section bitset (index space = the 4 faces back to back)
    const secIdx = D[o + F_SEC];
    let rec = this.lots.get(lot);
    if (!rec) this.lots.set(lot, (rec = { secs: [], ax: D[o + F_AX], az: D[o + F_AZ] }));
    let off = 0;
    for (let k = 0; k < 4; k++) {
      this.faceOff[k] = off;
      off += this.Lc.set(s, k).count;
    }
    this.faceOff[4] = off;
    if (!rec.secs[secIdx]) rec.secs[secIdx] = new Uint8Array((off + 7) >> 3);
    const yaw = D[o + F_YAW];
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    const dx = D[o + F_CX] - D[o + F_AX], dz = D[o + F_CZ] - D[o + F_AZ];
    const lx = dx * c - dz * sn, lz = dx * sn + dz * c, ly = D[o + F_CY] - D[o + F_Y];
    toFace(f, s, lx, ly, lz, _fc);
    const R = D[o + F_R];
    const pd = _fc[2];
    if (pd > R || pd < -R) return;
    this.fSlot = slot;
    this.fUc = _fc[0];
    this.fVc = _fc[1];
    this.fPd = pd;
    this.fFace = f;
    this.fRec = rec;
    this.fSecIdx = secIdx;
    this.fLot = lot;
    this.fAx = D[o + F_AX];
    this.fAz = D[o + F_AZ];
    this.fY = D[o + F_Y];
    this.fCos = c;
    this.fSin = sn;
    L.forCells(_fc[0], _fc[1], Math.sqrt(R * R - pd * pd), this.onCell);
    this.fRec = null;
  }

  /** forCells callback (bound once): one candidate window of the current face. */
  private readonly onCell = (idx: number): void => {
    const L = this.L;
    if (!L.rect(idx, _rect)) return;
    const D = this.faces.data, o = this.fSlot * F_STRIDE;
    const um = (_rect[0] + _rect[1]) * 0.5, vm = (_rect[2] + _rect[3]) * 0.5;
    const du = um - this.fUc, dv = vm - this.fVc, pd = this.fPd;
    const d2 = du * du + dv * dv + pd * pd;
    const R = D[o + F_R];
    if (d2 > R * R) return;
    const bits = this.fRec!.secs[this.fSecIdx]!;
    const win = this.faceOff[this.fFace] + idx;
    if (bits[win >> 3] & (1 << (win & 7))) return;
    let p = D[o + F_CH];
    if (D[o + F_FO] > 0) p *= 1 - d2 / (R * R);
    if (p < 1 && hash3(this.fLot % 1000003, this.fSecIdx * 65536 + win, D[o + F_EV]) >= p) return;
    bits[win >> 3] |= 1 << (win & 7);
    // world point of the hole centre
    const s = this.sec;
    fromFace(this.fFace, s, um, vm, GLASS.lift, _lc);
    const c = this.fCos, sn = this.fSin;
    const wx = this.fAx + _lc[0] * c + _lc[2] * sn;
    const wz = this.fAz - _lc[0] * sn + _lc[2] * c;
    const wy = this.fY + _lc[1];
    const ddx = wx - D[o + F_CX], ddy = wy - D[o + F_CY], ddz = wz - D[o + F_CZ];
    const d = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
    const sp = D[o + F_SP];
    const t = D[o + F_T0] + (Number.isFinite(sp) ? d / Math.max(1, sp) : 0);
    const slot = this.wins.n >= GLASS.maxPendingWindows ? -1 : this.wins.alloc();
    if (slot < 0) {
      bits[win >> 3] &= ~(1 << (win & 7));
      this.dropped++;
      return;
    }
    const W = this.wins.data, w = slot * W_STRIDE;
    const seed = hash3(this.fSecIdx + 7, win, this.fLot % 999983);
    W[w + W_T] = t;
    W[w + W_X] = wx; W[w + W_Y] = wy; W[w + W_Z] = wz;
    W[w + W_YAW] = D[o + F_YAW] + FACE_YAW[this.fFace];
    W[w + W_W] = _rect[1] - _rect[0];
    W[w + W_H] = _rect[3] - _rect[2];
    W[w + W_SEED] = seed;
    W[w + W_LIT] = hash3(win, this.fSecIdx, 77) < s.lit ? 1 : 0;
    W[w + W_KIND] = _rect[4];
    W[w + W_LOT] = this.fLot; W[w + W_SEC] = this.fSecIdx; W[w + W_WIN] = win; W[w + W_FACE] = this.fFace;
    // face base centre (waterfalls): u = 0, v = baseOff
    fromFace(this.fFace, s, 0, s.baseOff, 0.8, _lc);
    W[w + W_FX] = this.fAx + _lc[0] * c + _lc[2] * sn;
    W[w + W_FZ] = this.fAz - _lc[0] * sn + _lc[2] * c;
    W[w + W_BASE] = this.fY;
    W[w + W_FW] = L.fw;
    W[w + W_TOP] = this.fY + (_rect[3] - s.baseOff);
    this.wins.push(slot);
  };

  // ───────────────────────── frame ─────────────────────────

  update(dt: number): void {
    if (!this.ready) return;
    this.time += dt;
    const now = this.time;
    this.brokenLast = this.brokenFrame;
    this.brokenFrame = 0;
    this.bursts = 0;
    const cam = this.ctx.engine.camera;
    _cam.copy(cam.position);
    // faces first (they feed the window queue)
    let nf = 0;
    const fmax = GLASS.facesPerFrame;
    while (nf < fmax && this.faces.peekT() <= now) {
      const s = this.faces.pop();
      this.popFace(s);
      this.faces.release(s);
      nf++;
    }
    let nw = 0;
    const wmax = GLASS.popsPerFrame;
    while (nw < wmax && this.wins.peekT() <= now) {
      const s = this.wins.pop();
      this.breakWindow(s);
      this.wins.release(s);
      nw++;
    }
    if (this.soundD < Infinity && now - this.soundT >= 1 / Math.max(1, GLASS.soundsPerS)) {
      this.soundT = now;
      this.ctx.events.emit('glassBreak', { position: _soundPos, shattered: true });
      this.soundD = Infinity;
    } else if (this.time - this.soundT > 0.5) this.soundD = Infinity;
    if (this.nFalls > 0) this.updateFalls(dt);
    if (this.holes) {
      this.holes.glow.value = GLASS.glow;
      this.holes.flush();
    }
    this.paneMesh?.flush();
  }

  private breakWindow(slot: number): void {
    const W = this.wins.data, w = slot * W_STRIDE;
    const lot = W[w + W_LOT];
    const kind = W[w + W_KIND];
    if (kind === 3) {
      this.breakPane(lot, W[w + W_WIN]);
      return;
    }
    if (this.liveLots.has(lot)) return;
    const rec = this.lots.get(lot);
    if (!rec) return; // restored meanwhile
    const off = this.ctx.origin.offset;
    const x = W[w + W_X] - off.x, y = W[w + W_Y], z = W[w + W_Z] - off.z;
    const yaw = W[w + W_YAW];
    const hs = this.allocSlot();
    if (hs >= 0 && this.holes) {
      this.overlays++;
      const root = this.holes.mesh.position;
      this.holes.set(hs, x - root.x, y - root.y, z - root.z, yaw, W[w + W_W], W[w + W_H], W[w + W_SEED], W[w + W_LIT], kind);
      this.slotLot[hs] = lot;
      this.slotSec[hs] = W[w + W_SEC];
      this.slotWin[hs] = W[w + W_WIN];
      this.slotAx[hs] = W[w + W_X];
      this.slotAz[hs] = W[w + W_Z];
      this.slotT[hs] = this.time;
    }
    this.broken++;
    this.brokenFrame++;
    // shards: out of the facade, fewer when a wave breaks a lot at once
    const nx = Math.sin(yaw), nz = Math.cos(yaw);
    _v.set(x + nx * 0.25, y, z + nz * 0.25);
    const dcam = _v.distanceTo(_cam);
    if (this.bursts < GLASS.burstsPerFrame && dcam < 700) {
      this.bursts++;
      const base = kind === K_SHOP ? GLASS.shardsShop : kind === K_PANE ? GLASS.shardsPane : GLASS.shards;
      const k = Math.max(0.25, Math.min(1, 60 / Math.max(60, this.brokenLast)));
      this.ctx.fx.glassShards(_v, Math.max(3, Math.round(base * k * (dcam > 250 ? 0.5 : 1))));
    }
    if (dcam < this.soundD) {
      this.soundD = dcam;
      _soundPos.copy(_v);
    }
    // a real glass wedge every N windows (near the camera)
    if (++this.physN >= GLASS.physicsEvery && dcam < GLASS.physicsShardDist) {
      this.physN = 0;
      const deb = this.ctx.damage?.debris;
      if (deb) {
        const sz = Math.min(0.6, 0.2 + 0.25 * Math.min(W[w + W_W], W[w + W_H]));
        _half.set(sz, 0.02, sz * 0.8);
        _vel.set(nx * (2 + Math.random() * 3), 0.5 + Math.random() * 2, nz * (2 + Math.random() * 3));
        _ang.set(Math.random() * 6 - 3, Math.random() * 6 - 3, Math.random() * 6 - 3);
        _q.setFromAxisAngle(_v2.set(0, 1, 0), yaw);
        deb.spawn({ position: _v2.set(x + nx * 0.4, y, z + nz * 0.4), quaternion: _q, half: _half, shape: 'wedge', look: 'glass', velocity: _vel, angular: _ang, life: 5, mass: 4, settle: 'fade' });
      }
    }
    if (kind === K_PANE) this.trackPane(W, w);
  }

  private allocSlot(): number {
    const cap = this.cap();
    if (this.nFreeSlots > 0) return this.freeSlots[--this.nFreeSlots];
    if (this.holes && this.holes.used < cap) return this.holes.used;
    this.reclaim(Math.max(16, cap >> 4));
    return this.nFreeSlots > 0 ? this.freeSlots[--this.nFreeSlots] : -1;
  }

  private cap(): number {
    const l = this.ctx.quality.level;
    const c = GLASS.caps;
    return Math.max(16, Math.min(MAX_CAP, l === 'low' ? c[0] : l === 'medium' ? c[1] : c[2]));
  }

  /** Over the cap: the k oldest holes far from the camera go back (their windows count as intact again). */
  private reclaim(k: number): void {
    const h = this.holes;
    if (!h) return;
    const off = this.ctx.origin.offset;
    const ax = _cam.x + off.x, az = _cam.z + off.z;
    let n = 0;
    const used = Math.min(h.used, this.cap());
    for (let s = 0; s < used; s++) {
      if (this.slotLot[s] < 0) continue;
      const d2 = (this.slotAx[s] - ax) ** 2 + (this.slotAz[s] - az) ** 2;
      this.scoreTmp[s] = this.slotT[s] + (d2 < 120 * 120 ? 1e7 : 0);
      this.idxTmp[n++] = s;
    }
    const sc = this.scoreTmp;
    const sub = this.idxTmp.subarray(0, n);
    sub.sort((a, b) => sc[a] - sc[b]);
    for (let i = 0; i < Math.min(k, n); i++) this.freeSlot(sub[i]);
  }

  private freeSlot(s: number): void {
    const lot = this.slotLot[s];
    if (lot < 0) return;
    const rec = this.lots.get(lot);
    const bits = rec?.secs[this.slotSec[s]];
    if (bits) {
      const win = this.slotWin[s];
      bits[win >> 3] &= ~(1 << (win & 7));
    }
    this.slotLot[s] = -1;
    this.holes?.hide(s);
    this.freeSlots[this.nFreeSlots++] = s;
    this.overlays--;
  }

  private clearOverlays(): void {
    this.slotLot.fill(-1);
    this.nFreeSlots = 0;
    this.overlays = 0;
    this.holes?.clear();
  }

  private applyCap(): void {
    const h = this.holes;
    if (!h) return;
    const cap = this.cap();
    if (h.used <= cap) return;
    for (let s = cap; s < h.used; s++) if (this.slotLot[s] >= 0) this.freeSlot(s);
    // free slots beyond the cap are forgotten
    let j = 0;
    for (let i = 0; i < this.nFreeSlots; i++) if (this.freeSlots[i] < cap) this.freeSlots[j++] = this.freeSlots[i];
    this.nFreeSlots = j;
    h.used = cap;
    h.flush();
  }

  private onActivated(set: string, lotId: number): void {
    const key = this.lotKey(set, lotId);
    this.liveLots.add(key);
    // D02 chunks take over: the lot's holes go
    const h = this.holes;
    if (h) for (let s = 0; s < h.used; s++) if (this.slotLot[s] === key) this.freeSlot(s);
    this.lots.delete(key);
  }

  private restoreNear(near: THREE.Vector3, radius: number): void {
    const off = this.ctx.origin.offset;
    const ax = near.x + off.x, az = near.z + off.z;
    const r2 = (radius + 60) ** 2;
    const h = this.holes;
    if (h) for (let s = 0; s < h.used; s++) if (this.slotLot[s] >= 0 && (this.slotAx[s] - ax) ** 2 + (this.slotAz[s] - az) ** 2 < r2) this.freeSlot(s);
    for (const [k, rec] of this.lots) if ((rec.ax - ax) ** 2 + (rec.az - az) ** 2 < r2) this.lots.delete(k);
    this.liveLots.clear();
    for (const g of this.groups) if ((g.cx - ax) ** 2 + (g.cz - az) ** 2 < r2) this.restoreGroup(g);
  }

  // ───────────────────────── glass waterfalls (curtain walls) ─────────────────────────

  private trackPane(W: Float64Array, w: number): void {
    const lot = W[w + W_LOT], sec = W[w + W_SEC], face = W[w + W_FACE];
    const now = this.time;
    let tr: Tracker | null = null;
    let oldest: Tracker = this.trackers[0];
    for (const t of this.trackers) {
      if (t.lot === lot && t.sec === sec && t.face === face) {
        tr = t;
        break;
      }
      if (t.last < oldest.last) oldest = t;
    }
    if (!tr) {
      tr = oldest;
      tr.lot = lot; tr.sec = sec; tr.face = face; tr.n = 0; tr.t0 = now; tr.poured = false; tr.top = 0;
    }
    if (now - tr.t0 > GLASS.waterfallWindowS) {
      tr.t0 = now;
      tr.n = 0;
    }
    tr.n++;
    tr.last = now;
    const top = W[w + W_TOP];
    if (top > tr.top) tr.top = top;
    if (tr.poured || tr.n < GLASS.waterfallPanes || tr.top - W[w + W_BASE] < 12) return;
    const l = this.ctx.quality.level;
    const maxF = GLASS.waterfalls[l === 'low' ? 0 : l === 'medium' ? 1 : 2];
    if (this.nFalls >= maxF) return;
    const f = this.falls.find((x) => !x.on);
    if (!f) return;
    tr.poured = true;
    const yaw = W[w + W_YAW];
    f.on = true;
    f.t = 0;
    f.acc = 0;
    f.x = W[w + W_FX];
    f.z = W[w + W_FZ];
    f.base = W[w + W_BASE];
    f.top = tr.top;
    f.w = W[w + W_FW];
    f.yaw = yaw;
    f.nx = Math.sin(yaw);
    f.nz = Math.cos(yaw);
    this.nFalls++;
    const off = this.ctx.origin.offset;
    this.fallPos.set(f.x - off.x, f.base, f.z - off.z);
    this.ctx.events.emit('glass.waterfall', { position: this.fallPos, width: f.w, height: f.top - f.base });
  }

  private updateFalls(dt: number): void {
    const off = this.ctx.origin.offset;
    const dur = Math.max(0.5, GLASS.waterfallS);
    const ps = this.ctx.quality.current.particleScale;
    const rate = (GLASS.waterfallParticles * Math.max(0.25, ps)) / dur;
    for (const f of this.falls) {
      if (!f.on) continue;
      f.t += dt;
      const k = Math.min(1, f.t / (dur * 0.8));
      const H = f.top - f.base;
      const front = f.top - H * k;
      // u axis of the face (perpendicular to the normal, horizontal)
      const ux = Math.cos(f.yaw), uz = -Math.sin(f.yaw);
      f.acc += rate * dt;
      let calls = 0;
      while (f.acc >= 4 && calls < 24) {
        f.acc -= 4;
        calls++;
        const u = (Math.random() - 0.5) * f.w;
        const y = front + (f.top - front) * Math.random() * Math.random();
        const out = 0.3 + Math.random() * 1.2;
        _v.set(f.x - off.x + ux * u + f.nx * (out - 0.8), Math.max(f.base + 0.5, y), f.z - off.z + uz * u + f.nz * (out - 0.8));
        // Z06: a real pouring sheet: GPU shards sliding down the face (they land as the glitter carpet), with a
        // billboard sparkle every other call
        const fx = this.ctx.fx;
        if (fx.debris) {
          const o = _pour;
          o.position.copy(_v);
          o.velocity!.set(f.nx * (0.8 + Math.random() * 1.2), -2 - Math.random() * 3, f.nz * (0.8 + Math.random() * 1.2));
          o.count = 6;
          o.floorY = f.base;
          fx.debris(o);
          if (calls & 1) fx.glassShards(_v, 1);
        } else this.ctx.fx.glassShards(_v, 4);
      }
      if (f.t >= dur) {
        f.on = false;
        this.nFalls--;
        _v.set(f.x - off.x + f.nx * 1.5, f.base, f.z - off.z + f.nz * 1.5);
        this.ctx.craters?.mark(_v, Math.max(3, f.w * 0.5), 'glitter');
        for (let i = 0; i < 4; i++) {
          const u = (i / 3 - 0.5) * f.w * 0.8;
          _v2.set(_v.x + ux * u, f.base + 0.3, _v.z + uz * u);
          this.ctx.fx.glassShards(_v2, 18);
        }
        this.considerSound(_v);
      }
    }
  }

  private considerSound(p: THREE.Vector3): void {
    const d = p.distanceTo(this.ctx.engine.camera.position);
    if (d < this.soundD) {
      this.soundD = d;
      _soundPos.copy(p);
    }
  }

  // ───────────────────────── registered panes ─────────────────────────

  private drawPane(g: PaneGroup, i: number): void {
    const pm = this.paneMesh;
    if (!pm || g.slot0 < 0) return;
    const off = this.ctx.origin.offset;
    const root = pm.mesh.position;
    const a = g.abs, o = i * 9;
    const nx = a[o + 3], ny = a[o + 4], nz = a[o + 5];
    const vx = a[o + 6], vy = a[o + 7], vz = a[o + 8];
    // u = up × normal
    const ux = vy * nz - vz * ny, uy = vz * nx - vx * nz, uz = vx * ny - vy * nx;
    const p = g.panes[i];
    pm.set(g.slot0 + i, a[o] - off.x - root.x, a[o + 1] - root.y, a[o + 2] - off.z - root.z, ux, uy, uz, vx, vy, vz, nx, ny, nz, p.w, p.h, g.tint);
  }

  private restoreGroup(g: PaneGroup): void {
    if (!g.alive) return;
    g.broken.fill(0);
    g.nBroken = 0;
    if (g.render) for (let i = 0; i < g.panes.length; i++) this.drawPane(g, i);
  }

  /** Current event vs registered panes: queue the ones reached (kind 3, lot = −1 − group id). */
  private panesInSphere(): void {
    if (this.groups.length === 0) return;
    const R = this.cR;
    for (const g of this.groups) {
      const gd = Math.sqrt((g.cx - this.cx) ** 2 + (g.cy - this.cy) ** 2 + (g.cz - this.cz) ** 2);
      if (gd > R + g.r) continue;
      const a = g.abs;
      for (let i = 0; i < g.panes.length; i++) {
        if (g.broken[i]) continue;
        const o = i * 9;
        const p = g.panes[i];
        const dx = a[o] - this.cx, dy = a[o + 1] - this.cy, dz = a[o + 2] - this.cz;
        const d = Math.max(0, Math.sqrt(dx * dx + dy * dy + dz * dz) - 0.5 * Math.min(p.w, p.h));
        const rr = Math.max(R, GLASS.paneR);
        if (d > rr) continue;
        let pr = this.cChance;
        if (this.cFalloff) pr *= 1 - (d * d) / (rr * rr);
        if (pr < 1 && Math.random() >= pr) continue;
        const slot = this.wins.alloc();
        if (slot < 0) return;
        g.broken[i] = 1;
        g.nBroken++;
        this.cEst++;
        const W = this.wins.data, w = slot * W_STRIDE;
        W[w + W_T] = this.time + (Number.isFinite(this.cSpeed) ? d / Math.max(1, this.cSpeed) : 0);
        W[w + W_KIND] = 3;
        W[w + W_LOT] = g.id;
        W[w + W_WIN] = i;
        this.wins.push(slot);
      }
    }
  }

  private breakPane(groupId: number, i: number): void {
    let g: PaneGroup | null = null;
    for (const x of this.groups) if (x.id === groupId) g = x;
    if (!g || !g.alive) return;
    if (g.render && g.slot0 >= 0) this.paneMesh?.hide(g.slot0 + i);
    try {
      g.onBreak?.(i);
    } catch (e) {
      console.warn('[glass] pane onBreak failed', e);
    }
    const off = this.ctx.origin.offset;
    const a = g.abs, o = i * 9;
    const p = g.panes[i];
    _v.set(a[o] - off.x + a[o + 3] * 0.2, a[o + 1], a[o + 2] - off.z + a[o + 5] * 0.2);
    this.broken++;
    const area = p.w * p.h;
    if (this.bursts < GLASS.burstsPerFrame) {
      this.bursts++;
      this.ctx.fx.glassShards(_v, Math.min(60, Math.round(10 + area * 5)));
    }
    if (area > 1.5) this.ctx.damage?.debris.burst(_v, { count: Math.min(6, 1 + Math.round(area / 3)), size: 0.3, look: 'glass', color: g.tint, speed: 4 });
    this.considerSound(_v);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.ready = false;
    this.faces.clear();
    this.wins.clear();
    this.holes?.dispose();
    this.paneMesh?.dispose();
    this.holes = null;
    this.paneMesh = null;
  }
}
