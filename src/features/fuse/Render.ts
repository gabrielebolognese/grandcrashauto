import * as THREE from 'three';
import { InstancedPool } from '../../core/InstancedPool';
import { libMaterial } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import { FUSE } from './config';
import { CAP, F_LIVE, type Store, type StoreView } from './Store';
import { FUSE_SCORCH, StrokeLog } from '../../ui/map/overlays'; // T2 hook (ASK-T6-mxrdkz22): scorch strokes on the map

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _d = new THREE.Vector3();
const _n = new THREE.Vector3();
const _x = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const ZP = new THREE.Vector3(0, 0, 1);

/** Stripe colours per kind (even / odd sample). */
const STRIPES: [number, number][] = [
  [0xe0262b, 0xf6f1ea], // detcord red / white
  [0x1c1b1b, 0x3b3633], // slow fuse black
  [0xff8a2a, 0xd8641a], // thermite orange
];
const KNOT_COL = [0xfff1d6, 0xd9c48a, 0xffc070];
const CHAR_COL = [0x1d1a18, 0x231f1c, 0x15110f];
const HOT = new THREE.Color(0xffd27a);
const WARM = new THREE.Color(0xff5a10);
const HOT_CAP = 4096;

/**
 * T6-N12 · cord rendering: ONE pool of oriented cylinder segments for every cord kind (instance colours = the stripes),
 * ONE pool of knot charges, ONE pool of flat char ribbons left by the flame (the scorched drawing: it stays until
 * `fuse clear`; thermite ribbons glow orange → black). 3 draws. Origin-shift free (InstancedPool).
 */
export class Render implements StoreView {
  private cord: InstancedPool | null = null;
  private knots: InstancedPool | null = null;
  private char: InstancedPool | null = null;
  private charMat: THREE.MeshBasicMaterial | null = null;
  private geos: THREE.BufferGeometry[] = [];
  /** Char FIFO (oldest first). */
  private readonly charSlots: Int32Array;
  private charHead = 0;
  private charN = 0;
  private charCap = 0;
  /** Hot thermite ribbons: slot + birth (game clock). */
  private readonly hotSlot = new Int32Array(HOT_CAP).fill(-1);
  private readonly hotT = new Float32Array(HOT_CAP);
  private hotHead = 0;
  private hotN = 0;
  chars = 0;

  /** T2 hook (ASK-T6-mxrdkz22): map scorch stroke logs by cord kind. */
  private readonly scorch: (StrokeLog | undefined)[] = [];

  constructor(private ctx: GameContext, private store: Store) {
    this.charSlots = new Int32Array(Math.max(256, FUSE.maxChar)).fill(-1);
  }

  init(): void {
    const ctx = this.ctx;
    const r = FUSE.cordR;
    const cyl = new THREE.CylinderGeometry(r, r, 1, 6, 1, true);
    cyl.rotateX(Math.PI / 2);
    cyl.translate(0, 0, 0.5);
    const knot = new THREE.IcosahedronGeometry(0.42, 0);
    knot.scale(1, 0.7, 1);
    const ribbon = new THREE.PlaneGeometry(1, 1);
    ribbon.rotateX(-Math.PI / 2);
    ribbon.translate(0, 0, 0.5);
    this.geos.push(cyl, knot, ribbon);
    const mat = libMaterial('ic.glossy', ctx);
    this.cord = new InstancedPool({ owner: 'fuse', geometry: cyl, material: mat, capacity: CAP, colors: true, maxDistance: 1500, name: 'fuse-cord', ctx });
    this.knots = new InstancedPool({ owner: 'fuse', geometry: knot, material: mat, capacity: 1024, colors: true, maxDistance: 2000, castShadow: true, name: 'fuse-knots', ctx });
    this.charMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
    this.charCap = this.charSlots.length;
    this.char = new InstancedPool({ owner: 'fuse', geometry: ribbon, material: this.charMat, capacity: this.charCap, colors: true, maxDistance: 3000, name: 'fuse-char', ctx });
    for (const p of [this.cord, this.knots, this.char]) {
      p.object.userData.owner = 'fuse';
      ctx.engine.scene.add(p.object);
    }
  }

  // ───────────────────────────── StoreView ─────────────────────────────

  segAdd(i: number): void {
    const S = this.store, P = this.cord;
    if (!P) return;
    const j = S.next[i];
    if (j < 0) return;
    _p.set(S.x[i], S.y[i], S.z[i]);
    _d.set(S.x[j] - _p.x, S.y[j] - _p.y, S.z[j] - _p.z);
    const len = _d.length();
    if (len < 1e-4) return;
    _d.multiplyScalar(1 / len);
    _q.setFromUnitVectors(ZP, _d);
    _m.compose(_p, _q, _s.set(1, 1, len));
    const st = STRIPES[S.kind[i]] ?? STRIPES[0];
    _c.setHex(S.ord[i] & 1 ? st[1] : st[0]);
    if (S.segSlot[i] >= 0) {
      P.set(S.segSlot[i], _m);
      P.setColor(S.segSlot[i], _c);
    } else S.segSlot[i] = P.add(_m, _c);
  }

  segRemove(i: number): void {
    const s = this.store.segSlot[i];
    if (s < 0) return;
    this.cord?.remove(s);
    this.store.segSlot[i] = -1;
  }

  knotAdd(i: number): void {
    const S = this.store, P = this.knots;
    if (!P || S.knotSlot[i] >= 0) return;
    _p.set(S.x[i] + S.nx[i] * 0.22, S.y[i] + S.ny[i] * 0.22, S.z[i] + S.nz[i] * 0.22);
    _q.setFromUnitVectors(_n.set(0, 1, 0), _d.set(S.nx[i], S.ny[i], S.nz[i]));
    _m.compose(_p, _q, _s.set(1, 1, 1));
    S.knotSlot[i] = P.add(_m, _c.setHex(KNOT_COL[S.kind[i]] ?? KNOT_COL[0]));
  }

  knotRemove(i: number): void {
    const s = this.store.knotSlot[i];
    if (s < 0) return;
    this.knots?.remove(s);
    this.store.knotSlot[i] = -1;
  }

  // ───────────────────────────── char ribbons ─────────────────────────────

  /** A burnt ribbon from sample i toward sample j (both still live) of kind k; `now` = game clock (thermite glow). */
  charSeg(ax: number, ay: number, az: number, bx: number, by: number, bz: number, nx: number, ny: number, nz: number, k: number, now: number): void {
    // T2 hook (ASK-T6-mxrdkz22): the burnt segment as a scorch stroke on the U02 map (one stroke log per cord kind)
    (this.scorch[k] ??= new StrokeLog(this.ctx, 'fuse', FUSE_SCORCH[k] ?? FUSE_SCORCH[0])).seg(ax, az, bx, bz);
    const P = this.char;
    if (!P) return;
    _d.set(bx - ax, by - ay, bz - az);
    const len = _d.length();
    if (len < 0.05) return;
    _d.multiplyScalar(1 / len);
    _n.set(nx, ny, nz);
    _x.crossVectors(_n, _d);
    if (_x.lengthSq() < 1e-6) _x.set(-_d.z, 0, _d.x);
    _x.normalize();
    _n.crossVectors(_d, _x).normalize();
    const w = k === 0 ? FUSE.charDet : k === 1 ? FUSE.charSlow : FUSE.charThermite;
    _x.multiplyScalar(w * (0.85 + Math.random() * 0.3));
    _d.multiplyScalar(len + 0.15);
    _m.makeBasis(_x, _n, _d);
    _m.setPosition(ax + nx * 0.05, ay + ny * 0.05, az + nz * 0.05);
    // FIFO: the oldest goes when full
    if (this.charN >= this.charCap) {
      const old = this.charSlots[this.charHead];
      if (old >= 0) P.remove(old);
      this.charHead = (this.charHead + 1) % this.charCap;
      this.charN--;
    }
    const slot = P.add(_m, k === 2 ? HOT : _c.setHex(CHAR_COL[k] ?? CHAR_COL[0]));
    this.charSlots[(this.charHead + this.charN) % this.charCap] = slot;
    this.charN++;
    this.chars = this.charN;
    if (k === 2) {
      const h = (this.hotHead + this.hotN) % HOT_CAP;
      if (this.hotN >= HOT_CAP) {
        this.hotHead = (this.hotHead + 1) % HOT_CAP;
        this.hotN--;
      }
      this.hotSlot[h] = slot;
      this.hotT[h] = now;
      this.hotN++;
    }
  }

  /** Thermite trenches cool: hot white-orange → orange → char. */
  update(now: number): void {
    const P = this.char;
    if (!P || this.hotN === 0) return;
    const T = Math.max(1, FUSE.meltCoolS);
    const n = this.hotN;
    for (let k = 0; k < n; k++) {
      const h = (this.hotHead + k) % HOT_CAP;
      const s = this.hotSlot[h];
      const age = now - this.hotT[h];
      if (s < 0) continue;
      const f = Math.min(1, age / T);
      if (f < 0.25) _c.copy(HOT).lerp(WARM, f / 0.25);
      else {
        const g = (f - 0.25) / 0.75;
        _c.setRGB(WARM.r + (0.08 - WARM.r) * g, WARM.g + (0.066 - WARM.g) * g, WARM.b + (0.06 - WARM.b) * g);
      }
      P.setColor(s, _c);
      if (f >= 1) this.hotSlot[h] = -1;
    }
    // drop the cooled head
    while (this.hotN > 0 && this.hotSlot[this.hotHead] < 0) {
      this.hotHead = (this.hotHead + 1) % HOT_CAP;
      this.hotN--;
    }
  }

  /** Every char ribbon goes (fuse clear / damage restore). */
  clearChar(): void {
    for (const l of this.scorch) l?.clear(); // T2 hook (ASK-T6-mxrdkz22)
    this.char?.clear();
    this.charSlots.fill(-1);
    this.charHead = this.charN = 0;
    this.hotSlot.fill(-1);
    this.hotHead = this.hotN = 0;
    this.chars = 0;
  }

  /** Every cord / knot instance is redrawn from the store (after a quality cap change etc.). */
  rebuild(): void {
    const S = this.store;
    this.cord?.clear();
    this.knots?.clear();
    S.segSlot.fill(-1);
    S.knotSlot.fill(-1);
    for (let i = 0; i < CAP; i++) {
      if (!(S.flags[i] & F_LIVE)) continue;
      this.segAdd(i);
      if (S.flags[i] & 1) this.knotAdd(i);
    }
  }

  warmItems(): { material: THREE.Material; instanced: 'color'; geometry: THREE.BufferGeometry }[] {
    const out: { material: THREE.Material; instanced: 'color'; geometry: THREE.BufferGeometry }[] = [];
    if (this.charMat && this.geos[2]) out.push({ material: this.charMat, instanced: 'color', geometry: this.geos[2] });
    return out;
  }

  dispose(): void {
    for (const l of this.scorch) l?.dispose(); // T2 hook (ASK-T6-mxrdkz22)
    this.scorch.length = 0;
    for (const p of [this.cord, this.knots, this.char]) {
      if (!p) continue;
      p.object.removeFromParent();
      p.dispose();
    }
    this.cord = this.knots = this.char = null;
    for (const g of this.geos) g.dispose();
    this.geos.length = 0;
    this.charMat?.dispose();
    this.charMat = null;
  }
}
