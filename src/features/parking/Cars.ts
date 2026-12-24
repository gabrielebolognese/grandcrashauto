import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { outcomeRng } from '../../core/take';
import type { GameContext } from '../../game/contracts';
import { farGeometries, KINDS, kindOf, prepareKinds, type KindId } from '../traffic/kinds';
import { makeTrafficDepthMaterial, makeTrafficMaterial, S_CRUSH } from '../traffic/TrafficRender';
import { PARKING } from './config';
import { bayCar, coreBlock, offEdge } from './gen';
import type { Deck } from './Deck';

/**
 * T5-N02 · Every parked car of every deck: ONE BatchedMesh (R04 traffic models + shader: same program, paint per
 * instance, state code in the colour alpha: hazards = the alarm wave, lights, crush, char). A car on a standing floor
 * is just an instance whose matrix = floor frame × bay pose (D03 moves the floor → its cars follow). A tilted floor
 * (> 8°) slides its cars (1D friction slide in the floor frame); a car past the open edge is promoted to a Rapier body
 * (≤ 40 / 16 live, near the player) or flies as an analytic ballistic instance that bounces off the floors below and
 * lands as crushed rubble. Positions are deck-relative (origin-free); bodies are Rapier (shifted by core).
 */

const MODELS: KindId[] = ['hatch', 'coupe', 'muscle', 'suv', 'van', 'hatch', 'suv', 'taxi'];
const PAINTS = [0xd8433a, 0x2f6fb5, 0xf2f2ee, 0x1e1e22, 0x8a9aa8, 0x3f8f5a, 0xf0c040, 0xff8a5a, 0x7a5ab0, 0x5cc8d6, 0xb8b8b4, 0x9a2a2a];
export const ST_LIGHTS = 2;
export const ST_HAZARD = 12;
export const ST_FLASH = 16;
export const ST_CHAR = 32 * 6;

export const M_PARKED = 0, M_BODY = 2, M_FLY = 3, M_RUBBLE = 4, M_GONE = 5;
const HALF_H = 0.72;
const G_ACC = 9.81;

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _up = new THREE.Vector3(0, 1, 0);
const _ax = new THREE.Vector3();
const _v4 = new THREE.Vector4();
const _c = new THREE.Color();
const _fx = new THREE.Vector3();
const _rt = { x: 0, y: 0, z: 0 };
const _rr = { x: 0, y: 0, z: 0, w: 1 };
const _rv = { x: 0, y: 0, z: 0 };

const KEEP = ['position', 'normal', 'color', 'paintMask', 'aEdge'];
/** A copy holding only the attributes every batched car geometry shares. */
function strip(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  for (const n of KEEP) {
    const a = src.getAttribute(n);
    if (a) g.setAttribute(n, (a as THREE.BufferAttribute).clone());
  }
  g.boundingBox = src.boundingBox?.clone() ?? null;
  g.boundingSphere = src.boundingSphere?.clone() ?? null;
  if (!g.boundingBox) g.computeBoundingBox();
  if (!g.boundingSphere) g.computeBoundingSphere();
  return g;
}

/** The farthest LOD: a 28-tri painted box (body + glass cabin + lamp faces + dark tyre block), batch attributes. */
function buildBoxCar(): THREE.BufferGeometry {
  const pos: number[] = [], col: number[] = [], pm: number[] = [];
  const c = new THREE.Color();
  const quad = (a: number[], b: number[], cc: number[], d: number[], hex: number, mask: number): void => {
    c.setHex(hex);
    for (const v of [a, b, cc, a, cc, d]) {
      pos.push(v[0], v[1], v[2]);
      col.push(c.r, c.g, c.b);
      pm.push(mask);
    }
  };
  const box = (x0: number, x1: number, y0: number, y1: number, z0: number, z1: number, side: number, sideMask: number, top: number, topMask: number, front: number, back: number, endMask: number, withTop: boolean): void => {
    quad([x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0], side, sideMask);
    quad([x0, y0, z1], [x0, y0, z0], [x0, y1, z0], [x0, y1, z1], side, sideMask);
    quad([x0, y0, z1], [x0, y1, z1], [x1, y1, z1], [x1, y0, z1], front, endMask);
    quad([x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [x0, y0, z0], back, endMask);
    if (withTop) quad([x0, y1, z0], [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], top, topMask);
  };
  box(-0.92, 0.92, 0.32, 0.98, -2.15, 2.15, 0xffffff, 1, 0xffffff, 1, 0xfff1d0, 0xff2a1a, 0.25, true);
  box(-0.8, 0.8, 0.98, 1.42, -1.3, 0.6, 0x223040, 0.5, 0xffffff, 1, 0x223040, 0x223040, 0.5, true);
  box(-0.9, 0.9, 0.0, 0.32, -1.7, 1.7, 0x1a1a1a, 0, 0x1a1a1a, 0, 0x1a1a1a, 0x1a1a1a, 0, false);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('paintMask', new THREE.Float32BufferAttribute(pm, 1));
  g.setAttribute('aEdge', new THREE.Float32BufferAttribute(new Float32Array((pos.length / 3) * 4), 4));
  g.computeVertexNormals();
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

export class ParkCars {
  readonly root = new THREE.Group();
  batch: THREE.BatchedMesh | null = null;
  private material: THREE.MeshStandardMaterial | null = null;
  private depthMat: THREE.MeshDepthMaterial | null = null;
  private geoNear: number[] = [];
  private geoFar = -1;
  private geoBox = -1;
  private boxGeo: THREE.BufferGeometry | null = null;
  private farGeo: THREE.BufferGeometry | null = null;
  private nearGeos: THREE.BufferGeometry[] = [];
  readonly cap: number;
  // per car
  deck: (Deck | null)[];
  floor: Int16Array;
  lx: Float32Array;
  lz: Float32Array;
  lyaw: Float32Array;
  sx: Float32Array;
  sz: Float32Array;
  svx: Float32Array;
  svz: Float32Array;
  mode: Uint8Array;
  kind: Uint8Array;
  paint: Float32Array;
  state: Int32Array;
  inst: Int32Array;
  near: Uint8Array;
  used: Uint8Array;
  px: Float32Array;
  py: Float32Array;
  pz: Float32Array;
  vx: Float32Array;
  vy: Float32Array;
  vz: Float32Array;
  qx: Float32Array;
  qy: Float32Array;
  qz: Float32Array;
  qw: Float32Array;
  wx: Float32Array;
  wy: Float32Array;
  wz: Float32Array;
  landY: Float32Array;
  bounces: Uint8Array;
  body: (RAPIER_T.RigidBody | null)[];
  calm: Float32Array;
  private fly: Int32Array;
  private nFly = 0;
  private live: number[] = [];
  private lodCursor = 0;
  private colorDirty = false;
  private sparkleT = 0;
  /** Landing callbacks (Deck → sound / dust / glass). */
  onLand: ((deck: Deck, i: number, speed: number) => void) | null = null;
  readonly stats = { cars: 0, poured: 0, promoted: 0, flying: 0, rubble: 0, crushed: 0 };

  constructor(readonly ctx: GameContext) {
    const phone = ctx.quality.isMobile || ctx.quality.level === 'low';
    const cap = (this.cap = phone ? PARKING.capacity.phone : PARKING.capacity.desktop);
    this.deck = new Array(cap).fill(null);
    this.body = new Array(cap).fill(null);
    this.floor = new Int16Array(cap);
    this.lx = new Float32Array(cap);
    this.lz = new Float32Array(cap);
    this.lyaw = new Float32Array(cap);
    this.sx = new Float32Array(cap);
    this.sz = new Float32Array(cap);
    this.svx = new Float32Array(cap);
    this.svz = new Float32Array(cap);
    this.mode = new Uint8Array(cap).fill(M_GONE);
    this.kind = new Uint8Array(cap);
    this.paint = new Float32Array(cap * 3);
    this.state = new Int32Array(cap);
    this.inst = new Int32Array(cap).fill(-1);
    this.near = new Uint8Array(cap);
    this.used = new Uint8Array(cap);
    this.px = new Float32Array(cap);
    this.py = new Float32Array(cap);
    this.pz = new Float32Array(cap);
    this.vx = new Float32Array(cap);
    this.vy = new Float32Array(cap);
    this.vz = new Float32Array(cap);
    this.qx = new Float32Array(cap);
    this.qy = new Float32Array(cap);
    this.qz = new Float32Array(cap);
    this.qw = new Float32Array(cap);
    this.wx = new Float32Array(cap);
    this.wy = new Float32Array(cap);
    this.wz = new Float32Array(cap);
    this.landY = new Float32Array(cap);
    this.bounces = new Uint8Array(cap);
    this.calm = new Float32Array(cap);
    this.fly = new Int32Array(cap);
  }

  init(): void {
    try {
      if (!KINDS[0].geo) prepareKinds(this.ctx);
      // own copies with exactly the batch's attributes (traffic hangs an instanced aState on the shared far car)
      const far = (this.farGeo = strip(farGeometries()[0]));
      const mat = makeTrafficMaterial();
      this.material = mat;
      const boxG = (this.boxGeo = buildBoxCar());
      let verts = far.getAttribute('position').count + boxG.getAttribute('position').count;
      const kinds = [...new Set(MODELS)];
      for (const k of kinds) verts += kindOf(k).geo?.getAttribute('position').count ?? 0;
      const b = new THREE.BatchedMesh(this.cap + 1, verts + 64, 0, mat);
      b.name = 'parking-cars';
      b.frustumCulled = false;
      b.perObjectFrustumCulled = true;
      b.sortObjects = false;
      b.castShadow = true;
      b.receiveShadow = true;
      this.depthMat = makeTrafficDepthMaterial();
      b.customDepthMaterial = this.depthMat;
      b.userData.warmup = true;
      b.userData.perfOwner = 'parking';
      this.geoBox = b.addGeometry(boxG);
      this.geoFar = b.addGeometry(far);
      this.geoNear = MODELS.map(() => this.geoFar);
      for (const k of kinds) {
        const src = kindOf(k).geo;
        if (!src) continue;
        const g = strip(src);
        this.nearGeos.push(g);
        const id = b.addGeometry(g);
        MODELS.forEach((mk, j) => {
          if (mk === k) this.geoNear[j] = id;
        });
      }
      // a dummy far instance (warm frames compile the batching-colour program)
      const d = b.addInstance(this.geoBox);
      b.setMatrixAt(d, _m.makeTranslation(0, -900, 0));
      b.setColorAt(d, _v4.set(1, 1, 1, 0));
      this.root.name = 'parking-cars';
      this.root.userData.owner = 'parking';
      this.root.add(b);
      this.ctx.engine.scene.add(this.root);
      this.batch = b;
    } catch (err) {
      reportError('[parking] car pool init failed', err);
    }
  }

  dispose(): void {
    for (let i = 0; i < this.cap; i++) if (this.body[i]) this.dropBody(i, true);
    this.root.removeFromParent();
    this.batch?.dispose();
    this.farGeo?.dispose();
    this.boxGeo?.dispose();
    for (const g of this.nearGeos) g.dispose();
    this.nearGeos.length = 0;
    this.material?.dispose();
    this.depthMat?.dispose();
    this.batch = null;
  }

  // ─────────────────────────────── allocation ───────────────────────────────

  /** A contiguous range of n slots (first fit), or -1. */
  private alloc(n: number): number {
    let run = 0;
    for (let i = 0; i < this.cap; i++) {
      run = this.used[i] ? 0 : run + 1;
      if (run === n) {
        const s = i - n + 1;
        this.used.fill(1, s, i + 1);
        return s;
      }
    }
    return -1;
  }

  /** Park a deck's cars (filled bays; floors sorted ascending in the model). Fills deck.carBase / carCount / floorStart. */
  addDeck(d: Deck): void {
    const b = this.batch;
    const m = d.m;
    d.carBase = -1;
    d.carCount = 0;
    if (!b) return;
    const pick: number[] = [];
    const fill = m.fill;
    for (let j = 0; j < m.nBays; j++) if (bayCar(m, j).filled || fill >= 0.999) pick.push(j);
    let n = pick.length;
    let base = -1;
    while (n > 0 && (base = this.alloc(n)) < 0) n = Math.floor(n * 0.75);
    if (base < 0 || n <= 0) return;
    if (n < pick.length) pick.length = n;
    d.carBase = base;
    d.carCount = n;
    d.floorStart.fill(base + n);
    for (let q = n - 1; q >= 0; q--) d.floorStart[m.bays[pick[q] * 4]] = base + q;
    for (let k = d.floorStart.length - 2; k >= 0; k--) d.floorStart[k] = Math.min(d.floorStart[k], d.floorStart[k + 1]);
    for (let q = 0; q < n; q++) {
      const i = base + q, j = pick[q];
      const bc = bayCar(m, j);
      this.deck[i] = d;
      this.floor[i] = m.bays[j * 4];
      this.lx[i] = m.bays[j * 4 + 1];
      this.lz[i] = m.bays[j * 4 + 2];
      this.lyaw[i] = m.bays[j * 4 + 3] + (((bc.paint * 7 + j) % 5) - 2) * 0.012;
      this.sx[i] = this.sz[i] = this.svx[i] = this.svz[i] = 0;
      this.mode[i] = M_PARKED;
      this.kind[i] = bc.kind;
      _c.setHex(PAINTS[bc.paint]);
      this.paint[i * 3] = _c.r;
      this.paint[i * 3 + 1] = _c.g;
      this.paint[i * 3 + 2] = _c.b;
      this.state[i] = 0;
      this.near[i] = 0;
      try {
        this.inst[i] = b.addInstance(this.geoBox);
      } catch {
        this.inst[i] = -1;
      }
      this.writeColor(i);
      this.writeCar(i);
    }
    this.stats.cars += n;
  }

  removeDeck(d: Deck): void {
    if (d.carBase < 0) return;
    const b = this.batch;
    for (let i = d.carBase; i < d.carBase + d.carCount; i++) {
      if (this.body[i]) this.dropBody(i, true);
      if (b && this.inst[i] >= 0) {
        try {
          b.deleteInstance(this.inst[i]);
        } catch {
          /* gone */
        }
      }
      this.inst[i] = -1;
      this.deck[i] = null;
      this.mode[i] = M_GONE;
      this.used[i] = 0;
    }
    // drop flying ones of this deck
    let w = 0;
    for (let r = 0; r < this.nFly; r++) if (this.deck[this.fly[r]]) this.fly[w++] = this.fly[r];
    this.nFly = w;
    this.live = this.live.filter((i) => !!this.deck[i]);
    this.stats.cars -= d.carCount;
    d.carBase = -1;
    d.carCount = 0;
  }

  /** Put a deck's cars back in their bays (D01 restore / `parking reset`). */
  reparkDeck(d: Deck): void {
    if (d.carBase < 0) return;
    for (let i = d.carBase; i < d.carBase + d.carCount; i++) {
      if (this.body[i]) this.dropBody(i, true);
      this.mode[i] = M_PARKED;
      this.sx[i] = this.sz[i] = this.svx[i] = this.svz[i] = 0;
      this.state[i] = 0;
      this.writeColor(i);
      this.writeCar(i);
    }
    let w = 0;
    for (let r = 0; r < this.nFly; r++) if (this.deck[this.fly[r]] !== d) this.fly[w++] = this.fly[r];
    this.nFly = w;
    this.live = this.live.filter((i) => this.deck[i] !== d);
  }

  // ─────────────────────────────── writes ───────────────────────────────

  writeColor(i: number): void {
    const b = this.batch;
    if (!b || this.inst[i] < 0) return;
    _v4.set(this.paint[i * 3], this.paint[i * 3 + 1], this.paint[i * 3 + 2], this.state[i]);
    b.setColorAt(this.inst[i], _v4);
  }

  /** Set / clear state bits; colour upload deferred. */
  setState(i: number, on: number, off: number): void {
    const s = (this.state[i] & ~off) | on;
    if (s === this.state[i]) return;
    this.state[i] = s;
    this.writeColor(i);
  }

  /** Recompute car i's instance matrix from its mode. */
  writeCar(i: number): void {
    const b = this.batch;
    const d = this.deck[i];
    if (!b || !d || this.inst[i] < 0) return;
    const mo = this.mode[i];
    if (mo === M_GONE) {
      b.setMatrixAt(this.inst[i], _m.makeScale(0, 0, 0));
      return;
    }
    const ox = d.root.position.x - this.root.position.x, oy = d.root.position.y - this.root.position.y, oz = d.root.position.z - this.root.position.z;
    if (mo === M_PARKED) {
      const k = this.floor[i];
      if (d.slabState[k] === 2) {
        b.setMatrixAt(this.inst[i], _m.makeScale(0, 0, 0));
        return;
      }
      _q.setFromAxisAngle(_up, this.lyaw[i]);
      _p.set(this.lx[i] + this.sx[i], d.slabTop, this.lz[i] + this.sz[i]);
      _m.compose(_p, _q, _s);
      _m.premultiply(d.slabFrame[k]);
      _m.elements[12] += ox;
      _m.elements[13] += oy;
      _m.elements[14] += oz;
      b.setMatrixAt(this.inst[i], _m);
      return;
    }
    if (mo === M_BODY) {
      const body = this.body[i];
      if (!body) return;
      const t = body.translation(_rt);
      const r = body.rotation(_rr);
      _q.set(r.x, r.y, r.z, r.w);
      _p.set(0, -HALF_H, 0).applyQuaternion(_q);
      _p.x += t.x - this.root.position.x;
      _p.y += t.y - this.root.position.y;
      _p.z += t.z - this.root.position.z;
      b.setMatrixAt(this.inst[i], _m.compose(_p, _q, _s));
      return;
    }
    // flying / rubble: deck-relative pose (origin = car centre)
    _q.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]);
    _p.set(0, -HALF_H, 0).applyQuaternion(_q);
    _p.x += this.px[i] + ox;
    _p.y += this.py[i] + oy;
    _p.z += this.pz[i] + oz;
    b.setMatrixAt(this.inst[i], _m.compose(_p, _q, _s));
  }

  /** A floor moved (D03 write): its parked cars follow. */
  floorMoved(d: Deck, k: number): void {
    if (d.carBase < 0) return;
    const a = d.floorStart[k], e = d.floorStart[k + 1];
    for (let i = a; i < e; i++) if (this.mode[i] === M_PARKED) this.writeCar(i);
  }

  /** Every parked car of a deck rewritten (origin rebase, restore). */
  rewriteDeck(d: Deck): void {
    if (d.carBase < 0) return;
    for (let i = d.carBase; i < d.carBase + d.carCount; i++) this.writeCar(i);
  }

  // ─────────────────────────────── the pour ───────────────────────────────

  /**
   * Slide the cars of a tilted floor (frame rotation from slabFrame[k]); a car past the edge leaves. Returns the
   * number still on the floor.
   */
  slideFloor(d: Deck, k: number, dt: number): number {
    if (d.carBase < 0) return 0;
    const a = d.floorStart[k], e = d.floorStart[k + 1];
    if (a >= e) return 0;
    const el = d.slabFrame[k].elements;
    // gravity in the floor frame: -g × (row 1 of R)
    const gx = -G_ACC * el[1], gz = -G_ACC * el[9], gn = G_ACC * el[5];
    const mu = PARKING.friction;
    const gin = Math.sqrt(gx * gx + gz * gz);
    const fr = mu * Math.max(0, gn);
    let left = 0;
    for (let i = a; i < e; i++) {
      if (this.mode[i] !== M_PARKED) continue;
      left++;
      let vx = this.svx[i], vz = this.svz[i];
      const sp = Math.sqrt(vx * vx + vz * vz);
      if (sp < 0.02) {
        if (gin <= fr || gn < 0) {
          if (gn >= 0) continue;
        }
        const f = gin > 1e-6 ? Math.max(0, gin - fr) / gin : 0;
        vx += gx * f * dt;
        vz += gz * f * dt;
      } else {
        vx += (gx - (fr * vx) / sp) * dt;
        vz += (gz - (fr * vz) / sp) * dt;
        // friction never reverses a slide
        if (vx * this.svx[i] + vz * this.svz[i] < 0) vx = vz = 0;
      }
      this.svx[i] = vx;
      this.svz[i] = vz;
      let x = this.sx[i] + vx * dt, z = this.sz[i] + vz * dt;
      const X = this.lx[i] + x, Z = this.lz[i] + z;
      if (coreBlock(d.m, X, Z)) {
        // stopped by the shaft
        x = this.sx[i];
        z = this.sz[i];
        this.svx[i] = this.svz[i] = 0;
      }
      this.sx[i] = x;
      this.sz[i] = z;
      if (gn < 0.15 || offEdge(d.m, this.lx[i] + x, this.lz[i] + z)) {
        this.release(d, i);
        left--;
      } else this.writeCar(i);
    }
    return left;
  }

  /** Car i leaves its floor: a Rapier body near the player (budget permitting), else an analytic flyer. */
  release(d: Deck, i: number, kick = 0): void {
    const k = this.floor[i];
    const F = d.slabFrame[k];
    _q.setFromAxisAngle(_up, this.lyaw[i]);
    _p.set(this.lx[i] + this.sx[i], d.slabTop + HALF_H, this.lz[i] + this.sz[i]).applyMatrix4(F);
    _q2.setFromRotationMatrix(F);
    _q.premultiply(_q2);
    // velocity = floor velocity + slide (rotated into the world)
    _p2.set(this.svx[i], 0, this.svz[i]).applyQuaternion(_q2);
    const fv = d.slabVel;
    let vx = fv[k * 3] + _p2.x, vy = fv[k * 3 + 1] + _p2.y, vz = fv[k * 3 + 2] + _p2.z;
    if (kick > 0) {
      vx += (Math.random() - 0.5) * kick;
      vy += Math.random() * kick * 0.6;
      vz += (Math.random() - 0.5) * kick;
    }
    this.stats.poured++;
    d.poured++;
    this.setState(i, ST_LIGHTS | ST_HAZARD, 0);
    // promote?
    const f = this.ctx.control?.active?.focus;
    const cap = this.ctx.quality.isMobile ? PARKING.live.phone : PARKING.live.desktop;
    const lxw = _p.x + d.root.position.x, lyw = _p.y + d.root.position.y, lzw = _p.z + d.root.position.z;
    // never a body inside the floor's own D03 box (a rigid falling block would fling it out): the corners of a round floor
    const inBox = Math.abs(this.lx[i] + this.sx[i]) < d.m.hx + 0.6 && Math.abs(this.lz[i] + this.sz[i]) < d.m.hz + 0.6;
    const nearP = !inBox && !!f && (f.x - lxw) ** 2 + (f.y - lyw) ** 2 + (f.z - lzw) ** 2 < PARKING.promoteR * PARKING.promoteR;
    if (nearP) {
      if (this.live.length >= cap) this.retireOldest();
      if (this.live.length < cap && this.promote(i, lxw, lyw, lzw, _q, vx, vy, vz)) return;
    }
    // analytic flyer (deck-relative)
    this.mode[i] = M_FLY;
    this.px[i] = _p.x;
    this.py[i] = _p.y;
    this.pz[i] = _p.z;
    this.vx[i] = vx;
    this.vy[i] = vy;
    this.vz[i] = vz;
    this.qx[i] = _q.x;
    this.qy[i] = _q.y;
    this.qz[i] = _q.z;
    this.qw[i] = _q.w;
    const sp = 0.6 + Math.random() * 1.6;
    _ax.set(Math.random() - 0.5, (Math.random() - 0.5) * 0.4, Math.random() - 0.5).normalize().multiplyScalar(sp);
    this.wx[i] = _ax.x;
    this.wy[i] = _ax.y;
    this.wz[i] = _ax.z;
    this.bounces[i] = 0;
    this.landY[i] = d.landBelow(_p.x, _p.y - HALF_H, _p.z) + HALF_H * 0.6;
    this.fly[this.nFly++] = i;
    this.stats.flying++;
  }

  private promote(i: number, x: number, y: number, z: number, q: THREE.Quaternion, vx: number, vy: number, vz: number): boolean {
    const w = this.ctx.physics.world;
    if (!w) return false;
    try {
      const desc = RAPIER.RigidBodyDesc.dynamic().setTranslation(x, y, z).setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }).setLinvel(vx, vy, vz)
        .setAngvel({ x: (Math.random() - 0.5) * 1.2, y: (Math.random() - 0.5) * 0.8, z: (Math.random() - 0.5) * 1.2 }).setLinearDamping(0.02).setAngularDamping(0.2).setCcdEnabled(true);
      const body = w.createRigidBody(desc);
      const col = w.createCollider(
        RAPIER.ColliderDesc.cuboid(0.92, HALF_H, 2.15).setMass(PARKING.carMass).setFriction(0.7).setRestitution(0.12).setCollisionGroups(groups(G.PARKED, G.ALL)),
        body,
      );
      this.ctx.physics.tag(col, { kind: 'parkedCar', material: 'metal', data: { parking: i } });
      this.body[i] = body;
      this.mode[i] = M_BODY;
      this.calm[i] = 0;
      this.live.push(i);
      this.stats.promoted++;
      this.ctx.physicsBudget?.track(body, {
        owner: 'parking', priority: 2,
        onRemove: () => this.dropBody(i, false),
      });
      return true;
    } catch (err) {
      reportError('[parking] promote failed', err);
      return false;
    }
  }

  /** The body goes; the car stays where it is as static rubble. */
  dropBody(i: number, removeBody: boolean): void {
    const body = this.body[i];
    if (!body) return;
    try {
      const t = body.translation();
      const r = body.rotation();
      const d = this.deck[i];
      if (d) {
        this.px[i] = t.x - d.root.position.x;
        this.py[i] = t.y - d.root.position.y;
        this.pz[i] = t.z - d.root.position.z;
      }
      this.qx[i] = r.x;
      this.qy[i] = r.y;
      this.qz[i] = r.z;
      this.qw[i] = r.w;
    } catch {
      /* gone */
    }
    this.body[i] = null;
    if (removeBody) {
      try {
        this.ctx.physicsBudget?.untrack?.(body);
        this.ctx.physics.removeBody(body);
      } catch {
        /* gone */
      }
    }
    const k = this.live.indexOf(i);
    if (k >= 0) this.live.splice(k, 1);
    if (this.mode[i] === M_BODY) {
      this.mode[i] = M_RUBBLE;
      this.stats.rubble++;
      this.writeCar(i);
    }
  }

  private retireOldest(): void {
    // the calmest first, else the oldest
    let best = -1, bc = -1;
    for (const i of this.live) if (this.calm[i] > bc) (bc = this.calm[i]), (best = i);
    if (best < 0) best = this.live[0];
    if (best !== undefined && best >= 0) this.dropBody(best, true);
  }

  /** Pancake: the parked cars of floor k are crushed flat where they stand (10 % burn). */
  crushFloor(d: Deck, k: number, burn: (i: number) => void): number {
    if (d.carBase < 0) return 0;
    let n = 0;
    const rnd = outcomeRng('parking.burn', Math.round(d.m.ax), Math.round(d.m.az), k); // FR-0027
    for (let i = d.floorStart[k]; i < d.floorStart[k + 1]; i++) {
      if (this.mode[i] !== M_PARKED) continue;
      const lit = rnd() < PARKING.burnShare;
      this.setState(i, S_CRUSH | (lit ? ST_CHAR : 0), ST_HAZARD | ST_LIGHTS | ST_FLASH);
      if (lit) burn(i);
      n++;
    }
    this.stats.crushed += n;
    return n;
  }

  /** Deck-relative position of car i (parked: from its floor frame) → out. */
  carPos(d: Deck, i: number, out: THREE.Vector3): THREE.Vector3 {
    const mo = this.mode[i];
    if (mo === M_PARKED) return out.set(this.lx[i] + this.sx[i], d.slabTop + HALF_H, this.lz[i] + this.sz[i]).applyMatrix4(d.slabFrame[this.floor[i]]);
    if (mo === M_BODY && this.body[i]) {
      const t = this.body[i]!.translation(_rt);
      return out.set(t.x - d.root.position.x, t.y - d.root.position.y, t.z - d.root.position.z);
    }
    return out.set(this.px[i], this.py[i], this.pz[i]);
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const b = this.batch;
    if (!b) return;
    this.sparkleT = Math.max(0, this.sparkleT - dt);
    // analytic flyers
    let w = 0;
    for (let r = 0; r < this.nFly; r++) {
      const i = this.fly[r];
      const d = this.deck[i];
      if (!d || this.mode[i] !== M_FLY) continue;
      this.vy[i] -= G_ACC * dt;
      this.px[i] += this.vx[i] * dt;
      this.py[i] += this.vy[i] * dt;
      this.pz[i] += this.vz[i] * dt;
      // spin
      const wl = Math.sqrt(this.wx[i] ** 2 + this.wy[i] ** 2 + this.wz[i] ** 2);
      if (wl > 1e-4) {
        _ax.set(this.wx[i] / wl, this.wy[i] / wl, this.wz[i] / wl);
        _q2.setFromAxisAngle(_ax, wl * dt);
        _q.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]).premultiply(_q2);
        this.qx[i] = _q.x;
        this.qy[i] = _q.y;
        this.qz[i] = _q.z;
        this.qw[i] = _q.w;
      }
      if (this.py[i] <= this.landY[i] && this.vy[i] < 0) {
        const speed = -this.vy[i];
        this.py[i] = this.landY[i];
        this.onLand?.(d, i, speed);
        const nb = ++this.bounces[i];
        if (speed > 4 && nb < 3) {
          this.vy[i] = speed * PARKING.bounce;
          this.vx[i] *= 0.55;
          this.vz[i] *= 0.55;
          this.wx[i] = (Math.random() - 0.5) * 3;
          this.wz[i] = (Math.random() - 0.5) * 3;
          if (speed > 12) this.setState(i, S_CRUSH, ST_FLASH);
          this.landY[i] = d.landBelow(this.px[i], this.py[i] - 0.1, this.pz[i]) + HALF_H * 0.6;
          this.writeCar(i);
          this.fly[w++] = i;
          continue;
        }
        this.settleRubble(d, i, speed);
        continue;
      }
      this.writeCar(i);
      this.fly[w++] = i;
    }
    this.nFly = w;
    this.stats.flying = w;
    // live bodies
    for (let r = this.live.length - 1; r >= 0; r--) {
      const i = this.live[r];
      const body = this.body[i];
      if (!body) {
        this.live.splice(r, 1);
        continue;
      }
      const v = body.linvel(_rv);
      const sp = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
      this.calm[i] = sp < 0.6 ? this.calm[i] + dt : 0;
      if (this.calm[i] > 2.5 && !(this.state[i] & S_CRUSH) && sp < 0.3) this.setState(i, 0, ST_FLASH);
      this.writeCar(i);
    }
    // LOD: a slice of cars per frame: detailed model (near) · 60-tri silhouette (mid) · 28-tri box (far)
    const cam = this.ctx.engine.camera.position;
    const phone = this.ctx.quality.isMobile;
    const nr = phone ? PARKING.nearCars.phone : PARKING.nearCars.desktop;
    const mr = phone ? PARKING.midCars.phone : PARKING.midCars.desktop;
    const slice = Math.min(this.cap, 160);
    for (let s = 0; s < slice; s++) {
      const i = this.lodCursor;
      this.lodCursor = (this.lodCursor + 1) % this.cap;
      const d = this.deck[i];
      if (!d || this.inst[i] < 0 || this.mode[i] === M_GONE) continue;
      this.carPos(d, i, _fx);
      const dx = _fx.x + d.root.position.x - cam.x, dy = _fx.y + d.root.position.y - cam.y, dz = _fx.z + d.root.position.z - cam.z;
      const q = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const cur = this.near[i];
      // hysteresis: 6 m around each band edge
      let want = cur;
      if (cur === 2) {
        if (q > nr + 6) want = q < mr ? 1 : 0;
      } else if (cur === 1) {
        if (q < nr - 6) want = 2;
        else if (q > mr + 6) want = 0;
      } else if (q < mr - 6) want = q < nr ? 2 : 1;
      if (want !== cur) {
        this.near[i] = want;
        try {
          b.setGeometryIdAt(this.inst[i], want === 2 ? this.geoNear[this.kind[i] % this.geoNear.length] : want === 1 ? this.geoFar : this.geoBox);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private settleRubble(d: Deck, i: number, speed: number): void {
    this.mode[i] = M_RUBBLE;
    // lie flat-ish: keep the yaw, random roll (upside down 1 in 3)
    _q.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]);
    _p.set(0, 0, 1).applyQuaternion(_q);
    const yaw = Math.atan2(_p.x, _p.z);
    const flip = Math.random() < 0.33 ? Math.PI : (Math.random() - 0.5) * 0.5;
    _q.setFromAxisAngle(_up, yaw);
    _q2.setFromAxisAngle(_ax.set(0, 0, 1).applyQuaternion(_q), flip);
    _q.premultiply(_q2);
    this.qx[i] = _q.x;
    this.qy[i] = _q.y;
    this.qz[i] = _q.z;
    this.qw[i] = _q.w;
    this.py[i] = this.landY[i] - HALF_H * 0.6 + (flip > 1 ? HALF_H * 1.6 : HALF_H * 0.75);
    this.setState(i, speed > 9 ? S_CRUSH : 0, ST_FLASH);
    this.stats.rubble++;
    this.writeCar(i);
  }

  /** ≤ 6 glass sparkles per second (D06 shardBurst). */
  sparkleOk(): boolean {
    if (this.sparkleT > 0) return false;
    this.sparkleT = 1 / 6;
    return true;
  }

  get liveCount(): number {
    return this.live.length;
  }

  /** Every promoted car near a point goes back to rubble (cleanup). */
  cleanup(): void {
    for (const i of [...this.live]) this.dropBody(i, true);
  }

}
