import * as THREE from 'three';
import RAPIER from '@dimforge/rapier3d-compat';
import { G, groups } from '../../core/Physics';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { PK_CUT, PK_GALLERY, PK_HAIRPIN, PK_LEDGE, type Pass } from '../../highway/net/pass';
import { halfPavedMax } from '../../highway/net/route';
import { GeoB } from '../works/geo';
import { PASSCFG } from './config';
import { PC, passKit, type PassKit } from './kit';

/**
 * T5-N09 · one built Switchback Pass (everything beside the road; the road itself is an R01 country route drawn by
 * chunkBuild): stone parapets on the valley side of every leg and around every hairpin (instanced blocks, 10 m
 * panels = one cuboid collider each, bursting on a > 9 m/s car hit or a blast), numbered bend boards + the summit
 * board (one canvas atlas), the summit (car park, stone hut whose roof flips off, café terrace, radio mast, the col
 * kicker), avalanche galleries (instanced roof panels on columns), snow slabs, rockfall nets (posts + one merged net
 * mesh), the two runaway truck ramps (gravel beds) with sand-barrel fields, snow poles.
 * Root at the anchor (LOCAL = ABSOLUTE anchor − origin at build; core shifts it). Colliders via ctx.colliders.
 */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Color();

const HW = halfPavedMax(1, 'country');
const SIGN_W = 1024;

export interface GalleryPiece {
  /** 0 roof panel, 1 column, 2 back wall */
  kind: number;
  gal: number;
  inst: number;
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
  yaw: number;
  pitch: number;
  roll: number;
  hp: number;
  down: boolean;
}

export class Site {
  readonly root = new THREE.Group();
  readonly ax: number;
  readonly az: number;
  ready = false;
  private kit: PassKit;
  // ── parapets ──
  /** per block: LOCAL-to-root centre, yaw, pitch, length, panel */
  private bx: Float32Array = new Float32Array(0);
  private by: Float32Array = new Float32Array(0);
  private bz: Float32Array = new Float32Array(0);
  private byaw: Float32Array = new Float32Array(0);
  private bpitch: Float32Array = new Float32Array(0);
  private blen: Float32Array = new Float32Array(0);
  private nBlocks = 0;
  blocks: THREE.InstancedMesh | null = null;
  /** per panel (4 blocks): ABSOLUTE chord centre, top y, yaw, pitch, length, first block, count, hp, broken, leg */
  panX: Float64Array = new Float64Array(0);
  panZ: Float64Array = new Float64Array(0);
  panY: Float32Array = new Float32Array(0);
  panYaw: Float32Array = new Float32Array(0);
  panPitch: Float32Array = new Float32Array(0);
  panLen: Float32Array = new Float32Array(0);
  panB0: Int32Array = new Int32Array(0);
  panBn: Uint8Array = new Uint8Array(0);
  panHp: Float32Array = new Float32Array(0);
  panBroken: Uint8Array = new Uint8Array(0);
  panLeg: Int16Array = new Int16Array(0);
  /** collider handle per panel (−1 none / not streamed) */
  panCol: Float64Array = new Float64Array(0);
  nPanels = 0;
  brokenCount = 0;
  // ── galleries / slabs (one instanced mesh of unit boxes with instance colours) ──
  pieces: GalleryPiece[] = [];
  slabInst: number[] = [];
  slabHp: number[] = [];
  slabDown: boolean[] = [];
  pieceMesh: THREE.InstancedMesh | null = null;
  // ── nets ──
  netMesh: THREE.Mesh | null = null;
  netReleased: boolean[] = [];
  /** anchors: 4 per net (ABSOLUTE), hp */
  anchorX: Float64Array = new Float64Array(0);
  anchorZ: Float64Array = new Float64Array(0);
  anchorY: Float32Array = new Float32Array(0);
  anchorHp: Float32Array = new Float32Array(0);
  // ── summit ──
  roof: THREE.Mesh | null = null;
  roofOff = false;
  mast: THREE.Mesh | null = null;
  mastHp = 2400;
  mastDown = false;
  hutHp = 900;
  // ── ramps: barrels ──
  barrels: THREE.InstancedMesh | null = null;
  barrelX: Float64Array = new Float64Array(0);
  barrelZ: Float64Array = new Float64Array(0);
  barrelY: Float32Array = new Float32Array(0);
  barrelDown: Uint8Array = new Uint8Array(0);
  private signTex: THREE.CanvasTexture | null = null;
  private signMat: THREE.MeshStandardMaterial | null = null;
  private colIds: number[] = [];
  private disposed = false;

  constructor(private ctx: GameContext, readonly p: Pass) {
    this.kit = passKit(ctx);
    const iC = Math.round(p.summitS / p.ds);
    this.ax = Math.round(p.x[iC]);
    this.az = Math.round(p.z[iC]);
    const o = ctx.origin.offset;
    this.root.position.set(this.ax - o.x, 0, this.az - o.z);
    this.root.name = `pass.${p.id}`;
    this.root.userData.owner = 'pass';
  }

  /** LOCAL scene position of an ABSOLUTE point (through the shifted root). */
  toLocal(ax: number, y: number, az: number, out: THREE.Vector3): THREE.Vector3 {
    return out.set(ax - this.ax + this.root.position.x, y, az - this.az + this.root.position.z);
  }

  // ───────────────────────────── build (sliced) ─────────────────────────────
  *build(): Generator<void, void> {
    const ctx = this.ctx;
    this.buildParapets();
    yield;
    this.buildGalleries();
    yield;
    this.buildNets();
    yield;
    this.buildStatic();
    yield;
    this.buildSigns();
    yield;
    this.buildBarrels();
    yield;
    this.buildColliders();
    if (this.disposed) return;
    ctx.engine.scene.add(this.root);
    this.ready = true;
  }

  /** Lateral point (ABSOLUTE x/z, road y) of sample i at offset l (+ = (−tz, tx)). */
  private lat(i: number, l: number, out: { x: number; y: number; z: number }): void {
    const p = this.p;
    const a = Math.max(0, i - 1), b = Math.min(p.n, i + 1);
    let tx = p.x[b] - p.x[a], tz = p.z[b] - p.z[a];
    const tl = len2(tx, tz) || 1;
    tx /= tl;
    tz /= tl;
    out.x = p.x[i] - tz * l;
    out.z = p.z[i] + tx * l;
    out.y = p.y[i];
  }

  /** Parapet sides at sample i: bit 1 = +l side, bit 2 = −l side. */
  private sidesAt(i: number): number {
    const p = this.p;
    const k = p.kind[i];
    if (k === PK_HAIRPIN) return 3;
    if (k !== PK_CUT) return 0;
    const lg = p.leg[i];
    const L = lg >= 0 ? p.legs.find((q) => q.id === lg) : undefined;
    if (!L) return 0;
    const a = Math.max(0, i - 1), b = Math.min(p.n, i + 1);
    const tx = p.x[b] - p.x[a], tz = p.z[b] - p.z[a];
    const nx = -tz, nz = tx; // +l
    return nx * L.vx + nz * L.vz >= 0 ? 1 : 2;
  }

  private buildParapets(): void {
    const p = this.p, ctx = this.ctx;
    const BL = PASSCFG.blockLen * (ctx.quality.level === 'low' ? 2 : 1);
    const cap = 6000;
    const bx: number[] = [], by: number[] = [], bz: number[] = [], byaw: number[] = [], bp: number[] = [], bl: number[] = [];
    const pan: { b0: number; bn: number; leg: number }[] = [];
    const off = HW + 0.55;
    const A = { x: 0, y: 0, z: 0 }, B = { x: 0, y: 0, z: 0 };
    for (const side of [1, -1]) {
      const bit = side > 0 ? 1 : 2;
      let run = false;
      let sx = 0, sy = 0, sz = 0, acc = 0;
      let panelOpen = -1;
      for (let i = 0; i < p.n; i++) {
        const on = (this.sidesAt(i) & bit) !== 0 && (this.sidesAt(i + 1) & bit) !== 0;
        if (!on) {
          run = false;
          panelOpen = -1;
          continue;
        }
        this.lat(i, side * off, A);
        this.lat(i + 1, side * off, B);
        if (!run) {
          run = true;
          sx = A.x;
          sy = A.y;
          sz = A.z;
          acc = 0;
        }
        acc = len2(B.x - sx, B.z - sz);
        if (acc >= BL && bx.length < cap) {
          const cx = (sx + B.x) / 2, cz = (sz + B.z) / 2, cy = (sy + B.y) / 2;
          bx.push(cx - this.ax);
          by.push(cy);
          bz.push(cz - this.az);
          byaw.push(Math.atan2(B.x - sx, B.z - sz));
          bp.push(Math.atan2(B.y - sy, acc));
          bl.push(acc);
          if (panelOpen < 0 || pan[panelOpen].bn >= 4) {
            pan.push({ b0: bx.length - 1, bn: 0, leg: p.leg[i] });
            panelOpen = pan.length - 1;
          }
          pan[panelOpen].bn++;
          sx = B.x;
          sy = B.y;
          sz = B.z;
        }
      }
    }
    const n = bx.length;
    this.nBlocks = n;
    this.bx = Float32Array.from(bx);
    this.by = Float32Array.from(by);
    this.bz = Float32Array.from(bz);
    this.byaw = Float32Array.from(byaw);
    this.bpitch = Float32Array.from(bp);
    this.blen = Float32Array.from(bl);
    const np = pan.length;
    this.nPanels = np;
    this.panX = new Float64Array(np);
    this.panZ = new Float64Array(np);
    this.panY = new Float32Array(np);
    this.panYaw = new Float32Array(np);
    this.panPitch = new Float32Array(np);
    this.panLen = new Float32Array(np);
    this.panB0 = new Int32Array(np);
    this.panBn = new Uint8Array(np);
    this.panHp = new Float32Array(np).fill(PASSCFG.parapetHp);
    this.panBroken = new Uint8Array(np);
    this.panLeg = new Int16Array(np);
    this.panCol = new Float64Array(np).fill(-1);
    for (let k = 0; k < np; k++) {
      const P0 = pan[k];
      const b0 = P0.b0, b1 = P0.b0 + P0.bn - 1;
      // chord from the first block's start to the last block's end
      const h0 = this.blen[b0] / 2, h1 = this.blen[b1] / 2;
      const x0 = this.bx[b0] - Math.sin(this.byaw[b0]) * h0, z0 = this.bz[b0] - Math.cos(this.byaw[b0]) * h0;
      const x1 = this.bx[b1] + Math.sin(this.byaw[b1]) * h1, z1 = this.bz[b1] + Math.cos(this.byaw[b1]) * h1;
      this.panX[k] = (x0 + x1) / 2 + this.ax;
      this.panZ[k] = (z0 + z1) / 2 + this.az;
      this.panY[k] = (this.by[b0] + this.by[b1]) / 2;
      this.panYaw[k] = Math.atan2(x1 - x0, z1 - z0);
      this.panLen[k] = len2(x1 - x0, z1 - z0);
      this.panPitch[k] = Math.atan2(this.by[b1] - this.by[b0], Math.max(0.5, this.panLen[k]));
      this.panB0[k] = b0;
      this.panBn[k] = P0.bn;
      this.panLeg[k] = P0.leg;
    }
    const im = new THREE.InstancedMesh(this.kit.block, this.kit.mat, Math.max(1, n));
    im.name = 'pass.parapets';
    im.userData.owner = 'pass';
    im.castShadow = !!ctx.quality.current.shadows;
    im.receiveShadow = true;
    for (let b = 0; b < n; b++) {
      this.blockMatrix(b, true);
      im.setMatrixAt(b, _m);
      const v = 0.86 + 0.14 * Math.abs(Math.sin(b * 7.31));
      im.setColorAt(b, _c.setRGB(PC.stone[0] * v * 1.25, PC.stone[1] * v * 1.25, PC.stone[2] * v * 1.25));
    }
    im.count = n;
    im.instanceMatrix.needsUpdate = true;
    if (im.instanceColor) im.instanceColor.needsUpdate = true;
    im.computeBoundingSphere();
    this.blocks = im;
    this.root.add(im);
  }

  private blockMatrix(b: number, show: boolean): void {
    _e.set(-this.bpitch[b], this.byaw[b], 0, 'YXZ');
    _q.setFromEuler(_e);
    _p.set(this.bx[b], this.by[b] - 0.05, this.bz[b]);
    if (show) _s.set(0.48, PASSCFG.parapetH + 0.05, this.blen[b] - 0.06);
    else _s.set(0, 0, 0);
    _m.compose(_p, _q, _s);
  }

  /** Hide / show the blocks of panel k. */
  setPanel(k: number, broken: boolean): void {
    const im = this.blocks;
    if (!im || k < 0 || k >= this.nPanels) return;
    if (!!this.panBroken[k] === broken) return;
    this.panBroken[k] = broken ? 1 : 0;
    this.brokenCount += broken ? 1 : -1;
    for (let b = this.panB0[k]; b < this.panB0[k] + this.panBn[k]; b++) {
      this.blockMatrix(b, !broken);
      im.setMatrixAt(b, _m);
    }
    im.instanceMatrix.needsUpdate = true;
    const h = this.panCol[k];
    if (h !== -1) {
      const c = this.ctx.physics.world.getCollider(h);
      if (c) c.setEnabled(!broken);
    }
    if (!broken) this.panHp[k] = PASSCFG.parapetHp;
  }

  /** Block centre of panel k's i-th block (LOCAL scene) — debris spawn points. */
  blockLocal(k: number, i: number, out: THREE.Vector3): THREE.Vector3 {
    const b = this.panB0[k] + Math.min(i, this.panBn[k] - 1);
    return out.set(this.bx[b] + this.root.position.x, this.by[b] + 0.35, this.bz[b] + this.root.position.z);
  }

  // ───────────────────────────── galleries + slabs ─────────────────────────────
  private buildGalleries(): void {
    const p = this.p;
    const P = { x: 0, y: 0, z: 0 }, Q = { x: 0, y: 0, z: 0 };
    p.galleries.forEach((g, gi) => {
      const L = p.legs.find((l) => l.id === g.leg);
      if (!L) return;
      const i0 = Math.max(1, Math.round(g.s0 / p.ds)), i1 = Math.min(p.n - 1, Math.round(g.s1 / p.ds));
      // valley side sign at the gallery middle
      const im = (i0 + i1) >> 1;
      const tx = p.x[im + 1] - p.x[im - 1], tz = p.z[im + 1] - p.z[im - 1];
      const vs = -tz * L.vx + tx * L.vz >= 0 ? 1 : -1;
      const H6 = 6.2;
      // columns every ~6 m on the valley side, roof panels every 12 m, back wall on the hill side
      const step = Math.max(1, Math.round(6 / p.ds));
      for (let i = i0; i <= i1; i += step) {
        this.lat(i, vs * (HW + 1.1), P);
        this.pieces.push({ kind: 1, gal: gi, inst: -1, x: P.x, y: P.y + H6 / 2, z: P.z, hx: 0.35, hy: H6 / 2, hz: 0.35, yaw: 0, pitch: 0, roll: 0, hp: PASSCFG.galleryHp, down: false });
      }
      const pstep = Math.max(2, Math.round(12 / p.ds));
      for (let i = i0; i < i1; i += pstep) {
        const j = Math.min(i1, i + pstep);
        this.lat(i, 0, P);
        this.lat(j, 0, Q);
        const cx = (P.x + Q.x) / 2, cz = (P.z + Q.z) / 2, cy = (P.y + Q.y) / 2;
        const yaw = Math.atan2(Q.x - P.x, Q.z - P.z);
        const len = len2(Q.x - P.x, Q.z - P.z);
        // roof spans the road + the back wall, sloping down toward the valley (~8°)
        const rx = Math.cos(yaw), rz = -Math.sin(yaw); // +X of the panel frame (THREE yaw)
        const half = HW + 2.2;
        this.pieces.push({ kind: 0, gal: gi, inst: -1, x: cx, y: cy + H6 + 0.2, z: cz, hx: half, hy: 0.35, hz: len / 2 + 0.05, yaw, pitch: 0, roll: vs * (rx * (-tz) + rz * tx >= 0 ? 1 : -1) * 0.14, hp: PASSCFG.galleryHp, down: false });
        // back wall on the hill side
        this.lat((i + j) >> 1, -vs * (HW + 1.4), P);
        this.pieces.push({ kind: 2, gal: gi, inst: -1, x: P.x, y: P.y + H6 / 2, z: P.z, hx: 0.6, hy: (H6 + 0.5) / 2, hz: len / 2 + 0.05, yaw, pitch: 0, roll: 0, hp: Infinity, down: false });
      }
    });
    const nSl = p.slabs.length;
    const cap = this.pieces.length + nSl;
    const mesh = new THREE.InstancedMesh(this.kit.block, this.kit.mat, Math.max(1, cap));
    mesh.name = 'pass.galleries';
    mesh.userData.owner = 'pass';
    mesh.castShadow = !!this.ctx.quality.current.shadows;
    mesh.receiveShadow = true;
    let k = 0;
    for (const pc of this.pieces) {
      pc.inst = k;
      this.pieceMatrix(pc, true);
      mesh.setMatrixAt(k, _m);
      const col = pc.kind === 0 ? PC.concrete : pc.kind === 1 ? PC.concreteDark : PC.stoneDark;
      mesh.setColorAt(k, _c.setRGB(col[0] * 1.2, col[1] * 1.2, col[2] * 1.2));
      k++;
    }
    for (let s = 0; s < nSl; s++) {
      const sl = p.slabs[s];
      _e.set(0, Math.atan2(sl.nx, sl.nz), 0, 'YXZ');
      _q.setFromEuler(_e);
      _p.set(sl.x - this.ax, sl.y - 0.6, sl.z - this.az);
      _s.set(sl.w, 2.2, 14);
      _m.compose(_p, _q, _s);
      mesh.setMatrixAt(k, _m);
      mesh.setColorAt(k, _c.setRGB(PC.snow[0], PC.snow[1], PC.snow[2]));
      this.slabInst.push(k);
      this.slabHp.push(PASSCFG.slabHp);
      this.slabDown.push(false);
      k++;
    }
    mesh.count = k;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
    this.pieceMesh = mesh;
    this.root.add(mesh);
  }

  pieceMatrix(pc: GalleryPiece, show: boolean): void {
    _e.set(pc.pitch, pc.yaw, pc.roll, 'YXZ');
    _q.setFromEuler(_e);
    _p.set(pc.x - this.ax, pc.y - pc.hy, pc.z - this.az);
    if (show) _s.set(pc.hx * 2, pc.hy * 2, pc.hz * 2);
    else _s.set(0, 0, 0);
    _m.compose(_p, _q, _s);
  }

  setPiece(pc: GalleryPiece, down: boolean): void {
    if (pc.down === down || !this.pieceMesh) return;
    pc.down = down;
    this.pieceMatrix(pc, !down);
    this.pieceMesh.setMatrixAt(pc.inst, _m);
    this.pieceMesh.instanceMatrix.needsUpdate = true;
    if (!down) pc.hp = PASSCFG.galleryHp;
  }

  setSlab(s: number, down: boolean): void {
    const mesh = this.pieceMesh;
    if (!mesh || this.slabDown[s] === down) return;
    this.slabDown[s] = down;
    const sl = this.p.slabs[s];
    _e.set(0, Math.atan2(sl.nx, sl.nz), 0, 'YXZ');
    _q.setFromEuler(_e);
    _p.set(sl.x - this.ax, sl.y - 0.6, sl.z - this.az);
    if (down) _s.set(0, 0, 0);
    else _s.set(sl.w, 2.2, 14);
    _m.compose(_p, _q, _s);
    mesh.setMatrixAt(this.slabInst[s], _m);
    mesh.instanceMatrix.needsUpdate = true;
    if (!down) this.slabHp[s] = PASSCFG.slabHp;
  }

  // ───────────────────────────── rockfall nets ─────────────────────────────
  private buildNets(): void {
    const p = this.p;
    const n = p.nets.length;
    this.netReleased = new Array(n).fill(false);
    this.anchorX = new Float64Array(n * 4);
    this.anchorZ = new Float64Array(n * 4);
    this.anchorY = new Float32Array(n * 4);
    this.anchorHp = new Float32Array(n * 4).fill(PASSCFG.anchorHp);
    for (let k = 0; k < n; k++) {
      const N = p.nets[k];
      for (let a = 0; a < 4; a++) {
        const u = a < 2 ? (a === 0 ? -0.5 : 0.5) : a === 2 ? -0.5 : 0.5;
        // anchors: two at the post feet ends, two up-slope (the cables)
        const up = a < 2 ? 0 : 7;
        const x = N.x + N.ax * u * N.w - N.nx * up, z = N.z + N.az * u * N.w - N.nz * up;
        this.anchorX[k * 4 + a] = x;
        this.anchorZ[k * 4 + a] = z;
        this.anchorY[k * 4 + a] = N.y + (a < 2 ? 0 : 3);
      }
    }
    this.rebuildNetMesh();
  }

  /** The merged net mesh (posts + mesh + cables) of every net still standing. */
  rebuildNetMesh(): void {
    const p = this.p;
    const b = new GeoB();
    for (let k = 0; k < p.nets.length; k++) {
      if (this.netReleased[k]) continue;
      const N = p.nets[k];
      const ox = N.x - this.ax, oz = N.z - this.az, oy = N.y;
      const posts = 2 + Math.floor(N.w / 10);
      const P = (u: number, h: number, sag: number): number[] => [ox + N.ax * u * N.w + N.nx * sag, oy + h, oz + N.az * u * N.w + N.nz * sag];
      for (let q = 0; q < posts; q++) {
        const u = -0.5 + q / (posts - 1);
        b.bar(P(u, -0.5, 0), P(u, N.h + 0.4, 0.6), 0.09, PC.steelDark);
        // cable up-slope
        b.bar(P(u, N.h + 0.4, 0.6), [ox + N.ax * u * N.w - N.nx * 7, oy + 3, oz + N.az * u * N.w - N.nz * 7], 0.025, PC.steel);
      }
      // net: diamond-ish grid of thin wires with a belly (rocks held behind it: a sag toward the uphill side)
      const cols = Math.max(6, Math.round(N.w / 2.2)), rows = 4;
      for (let q = 0; q <= cols; q++) {
        const u = -0.5 + q / cols;
        for (let r = 0; r < rows; r++) {
          const h0 = (r / rows) * N.h, h1 = ((r + 1) / rows) * N.h;
          const s0 = -Math.sin((r / rows) * Math.PI) * 0.9 * Math.cos(u * Math.PI), s1 = -Math.sin(((r + 1) / rows) * Math.PI) * 0.9 * Math.cos(u * Math.PI);
          b.bar(P(u, h0, s0 + (h0 / N.h) * 0.6), P(u, h1, s1 + (h1 / N.h) * 0.6), 0.025, PC.steel);
        }
      }
      for (let r = 0; r <= rows; r++) {
        const h = (r / rows) * N.h;
        for (let q = 0; q < cols; q++) {
          const u0 = -0.5 + q / cols, u1 = -0.5 + (q + 1) / cols;
          const sg = (u: number) => -Math.sin((r / rows) * Math.PI) * 0.9 * Math.cos(u * Math.PI) + (h / N.h) * 0.6;
          b.bar(P(u0, h, sg(u0)), P(u1, h, sg(u1)), 0.025, PC.steel);
        }
      }
      // the held rocks behind the net (a grey heap)
      for (let q = 0; q < 6; q++) {
        const u = -0.4 + (q / 5) * 0.8;
        const c = P(u, 0.9, -1.4);
        b.box(c[0], c[1], c[2], 1.2, 0.9, 1.0, PC.stoneDark, PC.stone);
      }
    }
    const geo = b.pos.length ? b.geometry() : null;
    if (this.netMesh) {
      this.netMesh.geometry.dispose();
      if (geo) this.netMesh.geometry = geo;
      this.netMesh.visible = !!geo;
      return;
    }
    if (!geo) return;
    const m = new THREE.Mesh(geo, this.kit.mat);
    m.name = 'pass.nets';
    m.userData.owner = 'pass';
    m.castShadow = false;
    this.netMesh = m;
    this.root.add(m);
  }

  // ───────────────────────────── static dressing (merged) ─────────────────────────────
  private buildStatic(): void {
    const p = this.p;
    const b = new GeoB();
    const rx = (x: number) => x - this.ax, rz = (z: number) => z - this.az;
    // snow poles: red/white every ~30 m on the valley side of legs
    const P = { x: 0, y: 0, z: 0 };
    const step = Math.max(1, Math.round(30 / p.ds));
    for (let i = 0; i <= p.n; i += step) {
      const sd = this.sidesAt(i);
      if (!sd) continue;
      const side = sd & 1 ? 1 : -1;
      this.lat(i, side * (HW + 1.3), P);
      for (let q = 0; q < 4; q++) b.box(rx(P.x), P.y + 0.45 + q * 0.5, rz(P.z), 0.05, 0.25, 0.05, q % 2 ? PC.white : PC.red);
    }
    // ledges: the legs that ride out over the cliff stand on stone buttresses (a half viaduct of corbelled piers)
    {
      const bstep = Math.max(2, Math.round(7 / p.ds));
      for (let i = 1; i < p.n; i += bstep) {
        if (p.kind[i] !== PK_LEDGE) continue;
        const drop = p.y[i] - p.g[i];
        if (drop < 3) continue;
        const a = Math.max(0, i - 1), c = Math.min(p.n, i + 1);
        let tx = p.x[c] - p.x[a], tz = p.z[c] - p.z[a];
        const tl = len2(tx, tz) || 1;
        tx /= tl;
        tz /= tl;
        const yaw = Math.atan2(tx, tz);
        const cx = rx(p.x[i]), cz = rz(p.z[i]);
        const h = drop + 1.5;
        // a tapered stone pier under the deck centre (wider at the foot) + a corbel cap under the deck
        const segs = Math.min(6, Math.max(1, Math.ceil(h / 6)));
        for (let q = 0; q < segs; q++) {
          const y0 = p.y[i] - 1.2 - (h * (q + 1)) / segs, y1 = p.y[i] - 1.2 - (h * q) / segs;
          const wq = 1.1 + 0.7 * ((q + 0.5) / segs);
          const cxq = cx, czq = cz;
          // box aligned to the road (yawed): 8 corners by hand
          const hx = wq, hz = 1.1;
          const sx2 = Math.cos(yaw), sz2 = -Math.sin(yaw);
          const P8 = (u: number, v: number, y: number): number[] => [cxq + sx2 * u + tx * v, y, czq + sz2 * u + tz * v];
          const k = q % 2 ? PC.stone : PC.stoneDark;
          b.quad(P8(-hx, -hz, y1), P8(hx, -hz, y1), P8(hx, -hz, y0), P8(-hx, -hz, y0), k);
          b.quad(P8(hx, hz, y1), P8(-hx, hz, y1), P8(-hx, hz, y0), P8(hx, hz, y0), k);
          b.quad(P8(hx, -hz, y1), P8(hx, hz, y1), P8(hx, hz, y0), P8(hx, -hz, y0), k);
          b.quad(P8(-hx, hz, y1), P8(-hx, -hz, y1), P8(-hx, -hz, y0), P8(-hx, hz, y0), k);
        }
        const sx3 = Math.cos(yaw), sz3 = -Math.sin(yaw);
        for (const sd of [-1, 1]) {
          const ox = cx + sx3 * sd * (HW - 0.4), oz = cz + sz3 * sd * (HW - 0.4);
          b.box(ox, p.y[i] - 1.1, oz, 0.5, 0.5, 0.5, PC.stoneTop);
        }
      }
    }
    // summit car park: asphalt slab + white bays + kerbs
    const pk = p.park;
    const fx = Math.sin(pk.yaw), fz = Math.cos(pk.yaw), sx = Math.cos(pk.yaw), sz = -Math.sin(pk.yaw);
    const pt = (u: number, v: number, y: number): number[] => [rx(pk.x) + fx * u + sx * v, pk.y + y, rz(pk.z) + fz * u + sz * v];
    b.quad(pt(-24, -12, 0.06), pt(-24, 12, 0.06), pt(24, 12, 0.06), pt(24, -12, 0.06), PC.asphalt);
    for (let q = -5; q <= 5; q++) b.quad(pt(q * 4 - 0.08, 2, 0.08), pt(q * 4 - 0.08, 9, 0.08), pt(q * 4 + 0.08, 9, 0.08), pt(q * 4 + 0.08, 2, 0.08), PC.white);
    // stone hut: walls, windows (glow at night), door, chimney; café terrace with parasols
    const h = p.hut;
    const hx = Math.sin(h.yaw), hz = Math.cos(h.yaw), hsx = Math.cos(h.yaw), hsz = -Math.sin(h.yaw);
    const hp = (u: number, v: number, y: number): number[] => [rx(h.x) + hx * u + hsx * v, h.y + y, rz(h.z) + hz * u + hsz * v];
    const hutBox = (u: number, v: number, y: number, du: number, dv: number, dy: number, k: readonly number[]) => {
      const c = hp(u, v, y);
      // axis-aligned in the hut frame: build with 8 corners
      const C8 = [hp(u - du, v - dv, y - dy), hp(u + du, v - dv, y - dy), hp(u + du, v + dv, y - dy), hp(u - du, v + dv, y - dy), hp(u - du, v - dv, y + dy), hp(u + du, v - dv, y + dy), hp(u + du, v + dv, y + dy), hp(u - du, v + dv, y + dy)];
      void c;
      b.quad(C8[4], C8[5], C8[6], C8[7], k);
      b.quad(C8[0], C8[3], C8[2], C8[1], k);
      b.quad(C8[0], C8[1], C8[5], C8[4], k);
      b.quad(C8[1], C8[2], C8[6], C8[5], k);
      b.quad(C8[2], C8[3], C8[7], C8[6], k);
      b.quad(C8[3], C8[0], C8[4], C8[7], k);
    };
    hutBox(0, 0, 1.6, 5, 4, 1.6, PC.stone);
    for (const v of [-2.2, 0, 2.2]) hutBox(5.02, v, 1.7, 0.03, 0.55, 0.5, PC.window);
    hutBox(-5.02, -1.5, 1.6, 0.03, 0.55, 0.5, PC.window);
    hutBox(5.02, 3.2, 1.05, 0.04, 0.5, 1.05, PC.wood);
    hutBox(-2.5, 2.5, 4.4, 0.5, 0.5, 1.2, PC.stoneDark);
    // terrace boards + 4 parasols
    hutBox(8, 0, 0.12, 3, 4, 0.12, PC.wood);
    for (const [u, v] of [[7, -2.5], [7, 2.5], [9.5, -2.5], [9.5, 2.5]]) {
      hutBox(u, v, 1.2, 0.05, 0.05, 1.2, PC.white);
      const c = hp(u, v, 2.4);
      for (let q = 0; q < 6; q++) {
        const a0 = (q / 6) * Math.PI * 2, a1 = ((q + 1) / 6) * Math.PI * 2;
        b.tri([c[0], c[1] + 0.35, c[2]], [c[0] + Math.cos(a0) * 1.4, c[1] - 0.1, c[2] + Math.sin(a0) * 1.4], [c[0] + Math.cos(a1) * 1.4, c[1] - 0.1, c[2] + Math.sin(a1) * 1.4], q % 2 ? PC.red : PC.white);
      }
      hutBox(u, v, 0.45, 0.35, 0.35, 0.03, PC.wood);
    }
    // col kicker (R05-style launch wedge) at the car park's end, pointing down face A
    {
      const k = p.kicker;
      const kx = Math.sin(k.yaw), kz = Math.cos(k.yaw), ksx = Math.cos(k.yaw), ksz = -Math.sin(k.yaw);
      const kp = (u: number, v: number, y: number): number[] => [rx(k.x) + kx * u + ksx * v, k.y + y, rz(k.z) + kz * u + ksz * v];
      const Lk = 14, Wk = 3.4, Hk = 3.2;
      b.quad(kp(0, -Wk, 0.02), kp(0, Wk, 0.02), kp(Lk, Wk, Hk), kp(Lk, -Wk, Hk), PC.yellow);
      b.quad(kp(Lk, -Wk, Hk), kp(Lk, Wk, Hk), kp(Lk, Wk, 0), kp(Lk, -Wk, 0), PC.black);
      b.tri(kp(0, -Wk, 0), kp(Lk, -Wk, Hk), kp(Lk, -Wk, 0), PC.orange);
      b.tri(kp(0, Wk, 0), kp(Lk, Wk, 0), kp(Lk, Wk, Hk), PC.orange);
      for (let q = 1; q < 7; q++) {
        const u = (q / 7) * Lk;
        const y = (u / Lk) * Hk + 0.03;
        b.quad(kp(u - 0.35, -Wk, y - 0.08), kp(u - 0.35, Wk, y - 0.08), kp(u + 0.35, Wk, y + 0.08), kp(u + 0.35, -Wk, y + 0.08), PC.black);
      }
    }
    // runaway ramps: gravel bed rising 12 %, kerbs, arrester mesh posts at the top
    for (const r of p.ramps) {
      const sxr = -r.dz, szr = r.dx;
      const rp = (u: number, v: number, dy: number): number[] => [rx(r.x) + r.dx * u + sxr * v, r.y + (r.rise * u) / r.len + dy, rz(r.z) + r.dz * u + szr * v];
      const segs = 10;
      for (let q = 0; q < segs; q++) {
        const u0 = (q / segs) * r.len, u1 = ((q + 1) / segs) * r.len;
        b.quad(rp(u0, -3.6, 0.12), rp(u0, 3.6, 0.12), rp(u1, 3.6, 0.12), rp(u1, -3.6, 0.12), q % 2 ? PC.gravel : [PC.gravel[0] * 0.92, PC.gravel[1] * 0.92, PC.gravel[2] * 0.92]);
        for (const v of [-3.9, 3.9]) {
          b.quad(rp(u0, v - 0.3, 0.0), rp(u1, v - 0.3, 0.0), rp(u1, v - 0.3, 0.6), rp(u0, v - 0.3, 0.6), q % 2 ? PC.red : PC.white);
          b.quad(rp(u0, v + 0.3, 0.6), rp(u1, v + 0.3, 0.6), rp(u1, v - 0.3, 0.6), rp(u0, v - 0.3, 0.6), PC.concrete);
        }
      }
      for (const v of [-3.9, 3.9]) {
        const a = rp(r.len, v, 0), c = rp(r.len, v, 3.5);
        b.bar(a, c, 0.12, PC.steelDark);
      }
      b.bar(rp(r.len, -3.9, 3.4), rp(r.len, 3.9, 3.4), 0.08, PC.yellow);
    }
    // mast base (the lattice itself is its own mesh: it topples)
    const m = p.mast;
    b.box(rx(m.x), m.y + 0.4, rz(m.z), 3.2, 0.4, 3.2, PC.concrete);
    b.box(rx(m.x) + 4.5, m.y + 1.3, rz(m.z), 1.6, 1.3, 1.2, PC.concreteDark);
    // summit cairn + flag
    b.box(rx(pk.x) - sx * 15, pk.y + 1.0, rz(pk.z) - sz * 15, 1.1, 1.0, 1.1, PC.stoneDark, PC.stone);
    const st = new THREE.Mesh(b.geometry(), this.kit.mat);
    st.name = 'pass.static';
    st.userData.owner = 'pass';
    st.castShadow = !!this.ctx.quality.current.shadows;
    st.receiveShadow = true;
    this.root.add(st);
    // the hut roof (flips off in blasts)
    {
      const rb = new GeoB();
      const r0 = [-5.6, -4.6], r1 = [5.6, 4.6];
      const A0 = [r0[0], 3.2, r0[1]], A1 = [r1[0], 3.2, r0[1]], A2 = [r1[0], 3.2, r1[1]], A3 = [r0[0], 3.2, r1[1]];
      const R0 = [r0[0], 5.4, 0], R1 = [r1[0], 5.4, 0];
      rb.quad(A0, A1, R1, R0, PC.roof);
      rb.quad(A2, A3, R0, R1, PC.roof);
      rb.tri(A0, R0, A3, PC.stoneDark);
      rb.tri(A1, A2, R1, PC.stoneDark);
      const roof = new THREE.Mesh(rb.geometry(), this.kit.mat);
      roof.name = 'pass.roof';
      roof.userData.owner = 'pass';
      roof.position.set(rx(h.x), h.y, rz(h.z));
      // the hut frame: u along (sin yaw, cos yaw) = the roof's local x → rotation yaw − π/2
      roof.rotation.y = h.yaw - Math.PI / 2;
      roof.castShadow = !!this.ctx.quality.current.shadows;
      this.roof = roof;
      this.root.add(roof);
    }
    // the radio mast: a 60 m tapering lattice with a red beacon (pivot at its foot)
    {
      const mb = new GeoB();
      const Hm = 60;
      const half = (y: number) => 1.6 * (1 - (y / Hm) * 0.8);
      const corner = (q: number, y: number): number[] => {
        const a = (q / 4) * Math.PI * 2 + Math.PI / 4;
        return [Math.cos(a) * half(y) * Math.SQRT2, y, Math.sin(a) * half(y) * Math.SQRT2];
      };
      for (let q = 0; q < 4; q++) mb.bar(corner(q, 0.8), corner(q, Hm), 0.09, PC.red);
      for (let y = 0.8; y < Hm - 1; y += 4) {
        for (let q = 0; q < 4; q++) {
          mb.bar(corner(q, y), corner((q + 1) % 4, y + 4), 0.04, PC.white);
          mb.bar(corner(q, y + 4), corner((q + 1) % 4, y + 4), 0.04, PC.white);
        }
      }
      mb.box(0, Hm + 0.6, 0, 0.4, 0.6, 0.4, PC.window);
      for (const yy of [22, 40]) mb.box(0.9, yy, 0.9, 0.5, 0.9, 0.3, PC.white);
      const mast = new THREE.Mesh(mb.geometry(), this.kit.mat);
      mast.name = 'pass.mast';
      mast.userData.owner = 'pass';
      mast.position.set(rx(m.x), m.y, rz(m.z));
      mast.castShadow = !!this.ctx.quality.current.shadows;
      this.mast = mast;
      this.root.add(mast);
    }
  }

  // ───────────────────────────── signs (one canvas atlas per site) ─────────────────────────────
  private buildSigns(): void {
    const p = this.p;
    if (typeof document === 'undefined') return;
    const cv = document.createElement('canvas');
    cv.width = SIGN_W;
    cv.height = SIGN_W;
    const g = cv.getContext('2d');
    if (!g) return;
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, SIGN_W, SIGN_W);
    const total = p.bends.length;
    // bend cells 128 × 64 (8 per row, rows 0..12): red/white chevron band + "17 / 36"
    const cell = (n: number): [number, number] => [(n % 8) * 128, Math.floor(n / 8) * 64];
    p.bends.forEach((bd, k) => {
      if (k >= 104) return;
      const [x0, y0] = cell(k);
      g.fillStyle = '#ffffff';
      g.fillRect(x0, y0, 128, 64);
      g.fillStyle = '#d4140f';
      g.fillRect(x0, y0, 128, 18);
      g.fillStyle = '#ffffff';
      for (let q = 0; q < 6; q++) {
        g.beginPath();
        g.moveTo(x0 + 6 + q * 21, y0 + 2);
        g.lineTo(x0 + 16 + q * 21, y0 + 9);
        g.lineTo(x0 + 6 + q * 21, y0 + 16);
        g.lineTo(x0 + 11 + q * 21, y0 + 9);
        g.fill();
      }
      g.fillStyle = '#1a1a1a';
      g.font = 'bold 34px sans-serif';
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(`${bd.num}`, x0 + 46, y0 + 42);
      g.font = 'bold 18px sans-serif';
      g.fillText(`/ ${total}`, x0 + 98, y0 + 46);
      g.strokeStyle = '#1a1a1a';
      g.lineWidth = 3;
      g.strokeRect(x0 + 1.5, y0 + 1.5, 125, 61);
    });
    // summit board (rows 896..1024): brown with the col name and altitude
    g.fillStyle = '#6b3d1f';
    g.fillRect(0, 896, SIGN_W, 128);
    g.strokeStyle = '#f4e6c8';
    g.lineWidth = 6;
    g.strokeRect(8, 904, SIGN_W - 16, 112);
    g.fillStyle = '#f4e6c8';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = 'bold 56px serif';
    g.fillText(p.name, SIGN_W / 2, 944);
    g.font = 'bold 40px serif';
    g.fillText(`${Math.round(p.alt).toLocaleString('en-US')} m`, SIGN_W / 2, 996);
    // runaway ramp board (rows 832..896)
    g.fillStyle = '#0f5c2e';
    g.fillRect(0, 832, 512, 64);
    g.fillStyle = '#ffffff';
    g.font = 'bold 30px sans-serif';
    g.fillText('RUNAWAY TRUCK RAMP', 256, 864);
    g.fillStyle = '#ffd21f';
    g.fillRect(512, 832, 512, 64);
    g.fillStyle = '#111111';
    g.fillText(`STEEP DESCENT · ${Math.round(this.p.climb / 10) * 10} m · USE LOW GEAR`, 768, 864);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    this.signTex = tex;
    const mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.6, metalness: 0, side: THREE.DoubleSide });
    this.signMat = mat;
    // geometry: textured quads on posts (posts are in the same mesh: UV on a white texel)
    const pos: number[] = [], uv: number[] = [];
    const quad = (c: number[], ux: number, uz: number, w: number, hgt: number, u0: number, v0: number, u1: number, v1: number) => {
      const hx = ux * w / 2, hz = uz * w / 2;
      const a = [c[0] - hx, c[1], c[2] - hz], b2 = [c[0] + hx, c[1], c[2] + hz], c2 = [c[0] + hx, c[1] + hgt, c[2] + hz], d = [c[0] - hx, c[1] + hgt, c[2] - hz];
      pos.push(...a, ...b2, ...c2, ...a, ...c2, ...d);
      const U0 = u0 / SIGN_W, U1 = u1 / SIGN_W, V0 = 1 - v1 / SIGN_W, V1 = 1 - v0 / SIGN_W;
      uv.push(U0, V0, U1, V0, U1, V1, U0, V0, U1, V1, U0, V1);
    };
    const post = (x: number, y: number, z: number, hgt: number) => {
      const w = 0.06;
      for (const [dx, dz] of [[1, 0], [0, 1]]) {
        pos.push(x - dx * w, y, z - dz * w, x + dx * w, y, z + dz * w, x + dx * w, y + hgt, z + dz * w, x - dx * w, y, z - dz * w, x + dx * w, y + hgt, z + dz * w, x - dx * w, y + hgt, z - dz * w);
        for (let q = 0; q < 6; q++) uv.push(1000 / SIGN_W, 1 - 700 / SIGN_W);
      }
    };
    p.bends.forEach((bd, k) => {
      if (k >= 104) return;
      // outside the apex, facing the road (board plane ⟂ outward normal)
      const x = bd.x + bd.ox * (HW + 2.4) - this.ax, z = bd.z + bd.oz * (HW + 2.4) - this.az;
      const [x0, y0] = cell(k);
      post(x, bd.y, z, 1.2);
      quad([x, bd.y + 1.2, z], -bd.oz, bd.ox, 2.4, 1.2, x0, y0, x0 + 128, y0 + 64);
    });
    {
      const pk = p.park;
      const sx = Math.cos(pk.yaw), sz = -Math.sin(pk.yaw);
      const x = pk.x - sx * 13 - this.ax, z = pk.z - sz * 13 - this.az;
      post(x - Math.sin(pk.yaw) * 3.5, pk.y, z - Math.cos(pk.yaw) * 3.5, 2.2);
      post(x + Math.sin(pk.yaw) * 3.5, pk.y, z + Math.cos(pk.yaw) * 3.5, 2.2);
      quad([x, pk.y + 2.2, z], Math.sin(pk.yaw), Math.cos(pk.yaw), 8, 1.0, 0, 896, SIGN_W, 1024);
    }
    for (const r of p.ramps) {
      const x = r.x - r.dx * 40 + -r.dz * (HW + 2) - this.ax, z = r.z - r.dz * 40 + r.dx * (HW + 2) - this.az;
      post(x, r.y + (r.face === 0 ? 3 : 3), z, 1.8);
      quad([x, r.y + 4.8, z], -r.dz, r.dx, 4, 0.5, 0, 832, 512, 896);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uv), 2));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'pass.signs';
    mesh.userData.owner = 'pass';
    this.root.add(mesh);
  }

  // ───────────────────────────── barrels ─────────────────────────────
  private buildBarrels(): void {
    const p = this.p;
    const xs: number[] = [], zs: number[] = [], ys: number[] = [];
    for (const r of p.ramps) {
      const sxr = -r.dz, szr = r.dx;
      for (let row = 0; row < 3; row++)
        for (let q = -2; q <= 2; q++) {
          const u = r.len - 18 + row * 4.5, v = q * 1.3 + (row % 2) * 0.65;
          xs.push(r.x + r.dx * u + sxr * v);
          zs.push(r.z + r.dz * u + szr * v);
          ys.push(r.y + (r.rise * u) / r.len + 0.12);
        }
    }
    const n = xs.length;
    this.barrelX = Float64Array.from(xs);
    this.barrelZ = Float64Array.from(zs);
    this.barrelY = Float32Array.from(ys);
    this.barrelDown = new Uint8Array(n);
    const im = new THREE.InstancedMesh(this.kit.barrel, this.kit.mat, Math.max(1, n));
    im.name = 'pass.barrels';
    im.userData.owner = 'pass';
    for (let k = 0; k < n; k++) {
      _m.makeTranslation(xs[k] - this.ax, ys[k], zs[k] - this.az);
      im.setMatrixAt(k, _m);
    }
    im.count = n;
    im.instanceMatrix.needsUpdate = true;
    im.computeBoundingSphere();
    this.barrels = im;
    this.root.add(im);
  }

  setBarrel(k: number, down: boolean): void {
    const im = this.barrels;
    if (!im || !!this.barrelDown[k] === down) return;
    this.barrelDown[k] = down ? 1 : 0;
    if (down) _m.makeScale(0, 0, 0);
    else _m.makeTranslation(this.barrelX[k] - this.ax, this.barrelY[k], this.barrelZ[k] - this.az);
    im.setMatrixAt(k, _m);
    im.instanceMatrix.needsUpdate = true;
  }

  // ───────────────────────────── colliders (streamed) ─────────────────────────────
  private buildColliders(): void {
    const ctx = this.ctx;
    const cs = ctx.colliders;
    const grp = groups(G.WORLD);
    const PH = PASSCFG.parapetH;
    // parapet panels, 8 per entry
    for (let k0 = 0; k0 < this.nPanels; k0 += 8) {
      const k1 = Math.min(this.nPanels, k0 + 8);
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let k = k0; k < k1; k++) {
        minX = Math.min(minX, this.panX[k] - 7);
        maxX = Math.max(maxX, this.panX[k] + 7);
        minZ = Math.min(minZ, this.panZ[k] - 7);
        maxZ = Math.max(maxZ, this.panZ[k] + 7);
        minY = Math.min(minY, this.panY[k] - 2);
        maxY = Math.max(maxY, this.panY[k] + 3);
      }
      const id = cs.addStatic('pass', { minX, minY, minZ, maxX, maxY, maxZ }, () => {
        const out: RAPIER.Collider[] = [];
        const w = ctx.physics.world, o = ctx.origin.offset;
        for (let k = k0; k < k1; k++) {
          _e.set(-this.panPitch[k], this.panYaw[k], 0, 'YXZ');
          _q.setFromEuler(_e);
          const c = w.createCollider(
            RAPIER.ColliderDesc.cuboid(0.25, PH / 2 + 0.05, this.panLen[k] / 2 + 0.05)
              .setTranslation(this.panX[k] - o.x, this.panY[k] + PH / 2 - 0.05, this.panZ[k] - o.z)
              .setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w })
              .setCollisionGroups(grp)
              .setFriction(0.5),
          );
          ctx.physics.tag(c, { kind: 'staticProp', material: 'concrete', data: { pass: this.p.id, panel: k } });
          if (this.panBroken[k]) c.setEnabled(false);
          this.panCol[k] = c.handle;
          out.push(c);
        }
        return out;
      });
      this.colIds.push(id);
    }
    // gallery pieces (roof panels, columns, back walls)
    const P = this.pieces;
    for (let a = 0; a < P.length; a += 12) {
      const b = Math.min(P.length, a + 12);
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let k = a; k < b; k++) {
        const pc = P[k];
        const r = Math.max(pc.hx, pc.hz) + 1;
        minX = Math.min(minX, pc.x - r);
        maxX = Math.max(maxX, pc.x + r);
        minZ = Math.min(minZ, pc.z - r);
        maxZ = Math.max(maxZ, pc.z + r);
        minY = Math.min(minY, pc.y - 1);
        maxY = Math.max(maxY, pc.y + pc.hy * 2 + 1);
      }
      this.colIds.push(
        cs.addStatic('pass', { minX, minY, minZ, maxX, maxY, maxZ }, () => {
          const out: RAPIER.Collider[] = [];
          const w = ctx.physics.world, o = ctx.origin.offset;
          for (let k = a; k < b; k++) {
            const pc = P[k];
            _e.set(pc.pitch, pc.yaw, pc.roll, 'YXZ');
            _q.setFromEuler(_e);
            const c = w.createCollider(
              RAPIER.ColliderDesc.cuboid(pc.hx, pc.hy, pc.hz).setTranslation(pc.x - o.x, pc.y, pc.z - o.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp),
            );
            ctx.physics.tag(c, { kind: 'staticProp', material: 'concrete', data: { pass: this.p.id, piece: k } });
            if (pc.down) c.setEnabled(false);
            out.push(c);
          }
          return out;
        }),
      );
    }
    // hut, mast base, kicker, ramp beds
    const h = this.p.hut, m = this.p.mast, kk = this.p.kicker;
    const pad = (x: number, z: number, y: number, r: number) => ({ minX: x - r, minZ: z - r, maxX: x + r, maxZ: z + r, minY: y - 5, maxY: y + 70 });
    this.colIds.push(
      cs.addStatic('pass', pad(h.x, h.z, h.y, 20), () => {
        const w = ctx.physics.world, o = ctx.origin.offset;
        _e.set(0, h.yaw, 0, 'YXZ');
        _q.setFromEuler(_e);
        const c = w.createCollider(RAPIER.ColliderDesc.cuboid(4, 1.6, 5).setTranslation(h.x - o.x, h.y + 1.6, h.z - o.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp));
        ctx.physics.tag(c, { kind: 'staticProp', material: 'concrete', data: { pass: this.p.id, hut: 1 } });
        const out = [c];
        if (!this.mastDown) {
          const mc = w.createCollider(RAPIER.ColliderDesc.cuboid(1.7, 30, 1.7).setTranslation(m.x - o.x, m.y + 30, m.z - o.z).setCollisionGroups(grp));
          ctx.physics.tag(mc, { kind: 'staticProp', material: 'metal', data: { pass: this.p.id, mast: 1 } });
          out.push(mc);
        }
        // the kicker: a wedge (convex hull)
        const kx = Math.sin(kk.yaw), kz = Math.cos(kk.yaw), sx = Math.cos(kk.yaw), sz = -Math.sin(kk.yaw);
        const v: number[] = [];
        for (const [u, s, y] of [[0, -3.4, 0], [0, 3.4, 0], [14, 3.4, 0], [14, -3.4, 0], [14, 3.4, 3.2], [14, -3.4, 3.2]]) v.push(kk.x - o.x + kx * u + sx * s, kk.y + y, kk.z - o.z + kz * u + sz * s);
        const hd = RAPIER.ColliderDesc.convexHull(new Float32Array(v));
        if (hd) {
          const kc = w.createCollider(hd.setCollisionGroups(grp).setFriction(0.9));
          ctx.physics.tag(kc, { kind: 'road', material: 'asphalt', data: { pass: this.p.id, kicker: 1 } });
          out.push(kc);
        }
        return out;
      }),
    );
    for (const r of this.p.ramps) {
      const ex = r.x + r.dx * r.len, ez = r.z + r.dz * r.len;
      this.colIds.push(
        cs.addStatic('pass', { minX: Math.min(r.x, ex) - 8, maxX: Math.max(r.x, ex) + 8, minZ: Math.min(r.z, ez) - 8, maxZ: Math.max(r.z, ez) + 8, minY: r.y - 4, maxY: r.y + r.rise + 6 }, () => {
          const w = ctx.physics.world, o = ctx.origin.offset;
          const out: RAPIER.Collider[] = [];
          const yaw = Math.atan2(r.dx, r.dz), pitch = Math.atan2(r.rise, r.len);
          _e.set(-pitch, yaw, 0, 'YXZ');
          _q.setFromEuler(_e);
          const cl = Math.sqrt(r.len * r.len + r.rise * r.rise) / 2;
          const c = w.createCollider(
            RAPIER.ColliderDesc.cuboid(3.6, 0.5, cl).setTranslation(r.x + r.dx * r.len / 2 - o.x, r.y + r.rise / 2 - 0.38, r.z + r.dz * r.len / 2 - o.z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setCollisionGroups(grp).setFriction(1.2),
          );
          ctx.physics.tag(c, { kind: 'road', material: 'gravel', data: { pass: this.p.id, ramp: r.face } });
          out.push(c);
          return out;
        }),
      );
    }
  }

  /** Restore everything (parapets, galleries, slabs, nets, roof, mast, barrels). */
  restore(): void {
    for (let k = 0; k < this.nPanels; k++) if (this.panBroken[k]) this.setPanel(k, false);
    for (const pc of this.pieces) if (pc.down) this.setPiece(pc, false);
    for (let s = 0; s < this.slabDown.length; s++) if (this.slabDown[s]) this.setSlab(s, false);
    if (this.netReleased.some((v) => v)) {
      this.netReleased.fill(false);
      this.anchorHp.fill(PASSCFG.anchorHp);
      this.rebuildNetMesh();
    }
    if (this.roof) {
      this.roof.visible = true;
      this.roofOff = false;
    }
    this.hutHp = 900;
    if (this.mast) {
      this.mast.rotation.set(0, 0, 0);
      this.mast.visible = true;
    }
    this.mastDown = false;
    this.mastHp = 2400;
    for (let k = 0; k < this.barrelDown.length; k++) if (this.barrelDown[k]) this.setBarrel(k, false);
  }

  dispose(): void {
    this.disposed = true;
    for (const id of this.colIds) this.ctx.colliders.remove(id);
    this.colIds.length = 0;
    this.root.removeFromParent();
    this.root.traverse((o) => {
      const m = o as THREE.Mesh;
      // shared unit geometries (block, rock, barrel) stay; merged per-site ones go
      if (m.isMesh && m.geometry !== this.kit.block && m.geometry !== this.kit.barrel && m.geometry !== this.kit.rock) m.geometry.dispose();
    });
    this.blocks?.dispose();
    this.pieceMesh?.dispose();
    this.barrels?.dispose();
    this.signTex?.dispose();
    this.signMat?.dispose();
    this.ready = false;
  }
}

/** True when a leg / hairpin sample of the pass is open road (used by the tumble tracker). */
export function isPassRoadKind(k: number): boolean {
  return k === PK_CUT || k === PK_HAIRPIN || k === PK_GALLERY || k === PK_LEDGE;
}
