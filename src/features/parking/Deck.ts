import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import { libMaterial, sharedStandard } from '../../core/materials';
import type { GameContext } from '../../game/contracts';
import type { SegmentDef, LinkDef, StructureHandle } from '../collapse/types';
import { PARKING } from './config';
import { Elevator } from './Elevator';
import { DEG, FL, HX, flatLanes, helixRot, jumpH, JUMP_LIP_S, type DeckModel } from './gen';
import { buildFlatBase, buildFlatColumn, buildFlatRamp, buildFlatSlab, flatRampTrimesh, flatSlabTrimesh, kickerGeo } from './flatMesh';
import { GB, TB as TBc } from './geo';
import { buildBase, buildColumn, buildCoreBand, buildRail, buildRamp, buildRampGlow, buildRoof, buildSlab, rampY, roofTrimesh, slabTrimesh, T2 } from './helixMesh';
import type { TB } from './geo';
import { ST_FLASH, ST_LIGHTS } from './Cars';
import type { ParkingSystem } from './ParkingSystem';

/**
 * T5-N02 · One parking deck (Vertigo or a town deck): its meshes (instanced per floor: D03 moves a floor = one
 * instance matrix), its D03 structure (slab per floor + 4 column rings per floor), its static colliders (built near the
 * player, bound to the segments), its parked cars (ParkCars ranges), the pancake cascade, breakable cable rails, the
 * elevator and the roof ski jump (Vertigo).
 *
 * Frames: `slabFrame[k]` = slab k's segment frame relative to the deck root (world axes, origin = the root, which core
 * shifts with the floating origin): origin-free.
 */

const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _m3 = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

/** Merge two non-indexed position + colour geometries. */
function mergeTwo(a: THREE.BufferGeometry, b: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  for (const name of ['position', 'color']) {
    const x = a.getAttribute(name).array as Float32Array, y = b.getAttribute(name).array as Float32Array;
    const z = new Float32Array(x.length + y.length);
    z.set(x, 0);
    z.set(y, x.length);
    g.setAttribute(name, new THREE.BufferAttribute(z, 3));
  }
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}
const NEON = [0x5cc8d6, 0xff7a6b, 0xb8a6e8, 0x9ee0c8, 0xffe39a];
const _c = new THREE.Color();
const _hit = new THREE.Vector3();
const _fxp = new THREE.Vector3();
const _fxn = new THREE.Vector3(0, 1, 0);
const _imp = { x: 0, y: 0, z: 0 };
const _rt = { x: 0, y: 0, z: 0 };
const _rv = { x: 0, y: 0, z: 0 };

/** Rotate deck-axis (x, z) into world axes (three rotY(yaw)). */
function rot(yaw: number, x: number, z: number, out: THREE.Vector3, y = 0): THREE.Vector3 {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return out.set(x * c + z * s, y, -x * s + z * c);
}

export class Deck {
  readonly root = new THREE.Group();
  readonly F: number;
  readonly slabTop: number;
  readonly nSeg: number;
  readonly slabFrame: THREE.Matrix4[] = [];
  readonly restFrame: THREE.Matrix4[] = [];
  readonly slabState: Uint8Array;
  readonly slabVel: Float32Array;
  private lastP: Float32Array;
  private lastT: Float64Array;
  private ringFrame: THREE.Matrix4[] = [];
  private ringGone: Uint8Array;
  private pancake: Uint8Array;
  private goneQ: number[] = [];
  readonly floorStart: Int32Array;
  carBase = -1;
  carCount = 0;
  poured = 0;
  handle: StructureHandle | null = null;
  // meshes
  private floors: THREE.InstancedMesh | null = null;
  private ramps: THREE.InstancedMesh | null = null;
  private glow: THREE.InstancedMesh | null = null;
  private rails: THREE.InstancedMesh | null = null;
  private cols: THREE.InstancedMesh | null = null;
  private glass: THREE.InstancedMesh | null = null;
  private roof: THREE.Mesh | null = null;
  private base: THREE.Mesh | null = null;
  /** Entry barrier arms (helix): deck-local pivot x, z, direction angle (my convention), length; broken flags. */
  private arms: THREE.InstancedMesh | null = null;
  private armDef: number[] = [];
  private armBroken: Uint8Array = new Uint8Array(0);
  private panes: { unregister(): void } | null = null;
  private colsPer = 0;
  // physics
  body: RAPIER_T.RigidBody | null = null;
  private segCols: number[][] = [];
  private railCol: (RAPIER_T.Collider | null)[] = [];
  private railBroken: Uint8Array;
  private hatchCol: RAPIER_T.Collider | null = null;
  private colStep = 0;
  collidersOn = false;
  private colJob = false;
  elevator: Elevator | null = null;
  private pileTop = NaN;
  falling = 0;
  dist = 0;
  /** Alarm wave: start time (sys clock), floors lit so far, end. */
  alarmT0 = -1;
  alarmLit = -1;
  alarmCleared = -1;
  /** Roof jump: catapult / aim-assist state. */
  private launchT = -1;
  launches = 0;
  private distT = 0;
  readonly qYaw = new THREE.Quaternion();
  readonly floorsDown: Set<number> = new Set();

  constructor(readonly sys: ParkingSystem, readonly m: DeckModel) {
    this.F = m.floors;
    this.slabTop = m.slabT / 2;
    this.nSeg = this.F + 1 + this.F * 4;
    this.slabState = new Uint8Array(this.F + 1);
    this.slabVel = new Float32Array((this.F + 1) * 3);
    this.lastP = new Float32Array((this.F + 1) * 3);
    this.lastT = new Float64Array(this.F + 1).fill(-1);
    this.ringGone = new Uint8Array(this.F * 4 + 4);
    this.pancake = new Uint8Array(this.F + 1);
    this.floorStart = new Int32Array(this.F + 2);
    this.railBroken = new Uint8Array((this.F + 1) * HX.rail.n);
    this.qYaw.setFromAxisAngle(_up, m.yaw);
  }

  get ctx(): GameContext {
    return this.sys.ctx;
  }

  ringIndex(k: number, s: number): number {
    return this.F + 1 + (k - 1) * 4 + s;
  }

  /** Deck-relative → LOCAL. */
  toLocal(v: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    return out.copy(v).add(this.root.position);
  }

  /** LOCAL → deck axes (x, y above the street, z). */
  toDeck(x: number, y: number, z: number, out: THREE.Vector3): THREE.Vector3 {
    const dx = x - this.root.position.x, dz = z - this.root.position.z;
    return rot(-this.m.yaw, dx, dz, out, y - this.root.position.y);
  }

  // ─────────────────────────────── build ───────────────────────────────

  build(): void {
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    this.root.position.set(this.m.ax - o.x, this.m.y0, this.m.az - o.z);
    this.root.name = `parking-${this.m.id}`;
    this.root.userData.owner = 'parking';
    ctx.engine.scene.add(this.root);
    const yaw = this.m.yaw;
    for (let k = 0; k <= this.F; k++) {
      const f = new THREE.Matrix4().makeRotationY(yaw);
      f.setPosition(0, k * this.m.floorH - this.slabTop, 0);
      this.restFrame.push(f);
      this.slabFrame.push(f.clone());
    }
    for (let k = 1; k <= this.F; k++)
      for (const r of this.m.rings) {
        const f = new THREE.Matrix4().makeRotationY(yaw);
        rot(yaw, r.cx, r.cz, _p, (k - 1) * this.m.floorH + (this.m.floorH - this.m.slabT) / 2);
        f.setPosition(_p);
        this.ringFrame.push(f);
      }
    this.buildMeshes();
    for (let k = 0; k <= this.F; k++) this.slabVisual(k);
    for (let k = 1; k <= this.F; k++) for (let s = 0; s < 4; s++) this.ringVisual(k, s);
    this.cullBounds(); // T1 hook (HEALTH-853): see cullBounds
    this.sys.cars.addDeck(this);
    if (this.m.elevator) {
      this.elevator = new Elevator(this);
      this.elevator.build();
    }
    this.register();
  }

  // T1 hook (HEALTH-853): Vertigo is ~97k triangles (+ ~75k in the shadow map) and was drawn from anywhere in the
  // world (frustumCulled false). One generous deck-wide sphere (falling / pancaked pieces stay inside) lets the camera
  // AND the shadow camera cull the whole deck when it is off-screen / far from the player.
  private cullBounds(): void {
    const u = new THREE.Sphere();
    let any = false;
    for (const c of this.root.children) {
      const im = c as THREE.InstancedMesh;
      if (!im.isInstancedMesh) continue;
      im.computeBoundingSphere();
      if (!im.boundingSphere) continue;
      if (any) u.union(im.boundingSphere);
      else u.copy(im.boundingSphere);
      any = true;
    }
    if (!any) return;
    u.radius = u.radius * 1.25 + 30;
    for (const c of this.root.children) {
      const im = c as THREE.InstancedMesh;
      if (!im.isInstancedMesh) continue;
      im.boundingSphere = u.clone();
      im.frustumCulled = true;
    }
  }

  private inst(geo: THREE.BufferGeometry, mat: THREE.Material, n: number, shadow: boolean, name: string): THREE.InstancedMesh {
    const im = new THREE.InstancedMesh(geo, mat, Math.max(1, n));
    im.name = `parking-${this.m.id}-${name}`;
    im.frustumCulled = false;
    im.castShadow = shadow;
    im.receiveShadow = true;
    im.userData.owner = 'parking';
    for (let i = 0; i < Math.max(1, n); i++) im.setMatrixAt(i, ZERO);
    this.root.add(im);
    return im;
  }

  private mesh(geo: THREE.BufferGeometry, mat: THREE.Material, name: string): THREE.Mesh {
    const me = new THREE.Mesh(geo, mat);
    me.castShadow = true;
    me.receiveShadow = true;
    me.name = `parking-${this.m.id}-${name}`;
    me.userData.owner = 'parking';
    this.root.add(me);
    return me;
  }

  /** Town deck: floors (plate + landing, odd mirrored), lane ramps, columns, roof (+ kicker), plinth + sign. */
  private buildFlatMeshes(): void {
    const F = this.F, m = this.m;
    const conc = sharedStandard({ vertexColors: true, flatShading: true, roughness: 0.88, metalness: 0, side: THREE.DoubleSide });
    this.floors = this.inst(buildFlatSlab(m), conc, F, true, 'floors');
    this.ramps = this.inst(buildFlatRamp(m), conc, F, true, 'ramps');
    this.colsPer = Math.max(...m.rings.map((r) => r.cols.length / 2));
    this.cols = this.inst(buildFlatColumn(m), conc, F * 4 * this.colsPer, true, 'columns');
    const rg = buildFlatSlab(m, true);
    let roofGeo = rg;
    if (m.jump) {
      const b = new GB();
      kickerGeo(b, null, m);
      const kg = b.build();
      roofGeo = mergeTwo(rg, kg);
      rg.dispose();
      kg.dispose();
    }
    const roof = this.mesh(roofGeo, conc, 'roof');
    roof.matrixAutoUpdate = false;
    this.roof = roof;
    const base = this.mesh(buildFlatBase(m, m.plinth), conc, 'base');
    base.rotation.y = m.yaw;
    this.base = base;
  }

  private buildMeshes(): void {
    if (this.m.kind === 'flat') {
      this.buildFlatMeshes();
      return;
    }
    const F = this.F;
    const conc = sharedStandard({ vertexColors: true, flatShading: true, roughness: 0.88, metalness: 0, side: THREE.DoubleSide });
    const inst = (geo: THREE.BufferGeometry, mat: THREE.Material, n: number, shadow: boolean, name: string): THREE.InstancedMesh => this.inst(geo, mat, n, shadow, name);
    this.floors = inst(buildSlab(), conc, F - 1, true, 'floors');
    this.ramps = inst(buildRamp(), conc, F, true, 'ramps');
    const glow = inst(buildRampGlow(), libMaterial('emissive.neon'), F, false, 'glow');
    for (let k = 0; k < F; k++) glow.setColorAt(k, _c.setHex(NEON[k % NEON.length]));
    this.glow = glow;
    this.rails = inst(buildRail(), conc, F * HX.rail.n, false, 'rails');
    if (this.ctx.quality.isMobile) this.rails.visible = false; // phones: the cable rails are colliders only (tris)
    this.colsPer = this.m.rings[0].cols.length / 2;
    this.cols = inst(buildColumn(), conc, F * 4 * this.colsPer, true, 'columns');
    const glass = inst(buildCoreBand(), libMaterial('glass'), F - 1, false, 'core');
    glass.receiveShadow = false;
    this.glass = glass;
    const roof = new THREE.Mesh(buildRoof(), conc);
    roof.matrixAutoUpdate = false;
    roof.castShadow = true;
    roof.receiveShadow = true;
    roof.name = `parking-${this.m.id}-roof`;
    roof.userData.owner = 'parking';
    this.root.add(roof);
    this.roof = roof;
    const base = new THREE.Mesh(buildBase(this.kiosks()), conc);
    base.rotation.y = this.m.yaw;
    base.receiveShadow = true;
    base.castShadow = true;
    base.name = `parking-${this.m.id}-base`;
    base.userData.owner = 'parking';
    this.root.add(base);
    this.base = base;
    this.buildArms(conc);
    this.buildPanes();
  }

  /** Red / white barrier arms at the ramp foot and across the elevator lane (they snap when driven through). */
  private buildArms(mat: THREE.Material): void {
    const rm = (HX.rIn + HX.rOut) / 2;
    const a0 = 5 * DEG;
    // [pivot x, pivot z, direction (my angle), length, height]
    this.armDef = [
      Math.cos(a0) * (HX.rIn + 0.2), Math.sin(a0) * (HX.rIn + 0.2), a0, HX.rOut - HX.rIn - 0.6, 1.05,
      Math.cos(HX.doorG) * 10 - Math.sin(HX.doorG) * 2.6, Math.sin(HX.doorG) * 10 + Math.cos(HX.doorG) * 2.6, HX.doorG - Math.PI / 2, 5.0, 1.0,
    ];
    void rm;
    const n = this.armDef.length / 5;
    this.armBroken = new Uint8Array(n);
    const b = new GB();
    for (let x = 0; x < 6; x++) b.box(0.5 + x, 0, 0, 0.5, 0.06, 0.06, x % 2 ? 0xffffff : 0xd8433a);
    b.box(-0.15, -0.5, 0, 0.15, 0.55, 0.15, 0x8a9099);
    const im = this.inst(b.build(), mat, n, false, 'arms');
    this.arms = im;
    this.armVisuals();
  }

  private armVisuals(): void {
    const im = this.arms;
    if (!im) return;
    for (let i = 0; i < this.armBroken.length; i++) {
      const o = i * 5;
      if (this.armBroken[i]) {
        im.setMatrixAt(i, ZERO);
        continue;
      }
      // arm local +x along the direction (my angle a → three rotY(−a)), scaled to its length / 6
      _m.makeRotationY(-this.armDef[o + 2]).scale(_v.set(this.armDef[o + 3] / 6, 1, 1));
      _m.setPosition(this.armDef[o], this.armDef[o + 4], this.armDef[o + 1]);
      _m.premultiply(_m3.makeRotationY(this.m.yaw));
      im.setMatrixAt(i, _m);
    }
    im.instanceMatrix.needsUpdate = true;
  }

  /** Kiosk shop windows are D06 glass (they burst with blasts / rams). */
  private buildPanes(): void {
    const g = this.ctx.glass;
    if (!g) return;
    const panes = this.kiosks().map((k) => {
      const fx = Math.sin(k.yaw), fz = Math.cos(k.yaw);
      const n = rot(this.m.yaw, fx, fz, new THREE.Vector3());
      const c = rot(this.m.yaw, k.x + fx * 3.47, k.z + fz * 3.47, new THREE.Vector3(), 1.5).add(this.root.position);
      return { center: c, normal: n, up: new THREE.Vector3(0, 1, 0), w: 5.4, h: 1.9 };
    });
    try {
      this.panes = g.registerPanes({ panes, tint: 0xbfe6f2, render: true, owner: 'parking' });
    } catch (err) {
      reportError('[parking] kiosk glass failed', err);
    }
  }

  /** A car drove through an arm (deck-local position, speed): it snaps off. */
  private armCheck(p: THREE.Vector3, speed: number): void {
    if (speed < 1.5) return;
    for (let i = 0; i < this.armBroken.length; i++) {
      if (this.armBroken[i]) continue;
      const o = i * 5;
      const ax = this.armDef[o], az = this.armDef[o + 1], dir = this.armDef[o + 2], len = this.armDef[o + 3];
      const ux = Math.cos(dir), uz = Math.sin(dir);
      const t = (p.x - ax) * ux + (p.z - az) * uz;
      const l = -(p.x - ax) * uz + (p.z - az) * ux;
      if (t < -0.5 || t > len + 0.5 || Math.abs(l) > 1.6 || p.y > this.armDef[o + 4] + 2.5) continue;
      this.armBroken[i] = 1;
      this.armVisuals();
      rot(this.m.yaw, ax + ux * t, az + uz * t, _fxp, this.armDef[o + 4]).add(this.root.position);
      this.ctx.fx.debrisBurst?.({ position: _fxp.clone(), velocity: new THREE.Vector3(0, 4 + speed * 0.3, 0), count: 6, size: 0.3, kind: 'panel' });
      this.sys.sound.snap(_fxp);
    }
  }

  /** Kiosks in the 4 corners of the lot (world-aligned lot → deck axes). */
  private kiosks(): { x: number; z: number; yaw: number }[] {
    const out: { x: number; z: number; yaw: number }[] = [];
    const hw = 21.5, hd = 22.5;
    for (const [sx, sz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
      rot(-this.m.yaw, sx * hw, sz * hd, _p);
      // face outward to the nearer street (world ±z), expressed in deck axes
      out.push({ x: _p.x, z: _p.z, yaw: (sz > 0 ? 0 : Math.PI) - this.m.yaw });
    }
    return out;
  }

  dispose(): void {
    this.ctx.tasks.cancel(`parking.${this.m.id}`);
    try {
      this.panes?.unregister();
    } catch {
      /* gone */
    }
    this.panes = null;
    this.arms?.geometry.dispose();
    this.arms?.dispose();
    try {
      this.handle?.unregister();
    } catch {
      /* gone */
    }
    this.handle = null;
    this.sys.cars.removeDeck(this);
    this.elevator?.dispose();
    this.clearColliders();
    this.root.removeFromParent();
    for (const c of [this.floors, this.ramps, this.glow, this.rails, this.cols, this.glass]) {
      c?.geometry.dispose();
      c?.dispose();
    }
    this.roof?.geometry.dispose();
    this.base?.geometry.dispose();
  }

  // ─────────────────────────────── visuals ───────────────────────────────

  /** Flat decks: lane centre (deck x) of ramp k, z mirror of slab k. */
  private laneX(k: number): number {
    const ln = flatLanes(this.m.W);
    return k % 2 === 0 ? (ln.e0 + ln.e1) / 2 : (ln.o0 + ln.o1) / 2;
  }

  private flatVisual(k: number): void {
    const gone = this.slabState[k] === 2;
    const mz = k % 2 === 0 ? 1 : -1;
    if (k === this.F) {
      if (this.roof) {
        this.roof.visible = !gone;
        if (!gone) {
          this.roof.matrix.makeScale(1, 1, mz).premultiply(this.slabFrame[k]);
          this.roof.matrixWorldNeedsUpdate = true;
        }
      }
      return;
    }
    const M = gone ? ZERO : _m.makeScale(1, 1, mz).premultiply(this.slabFrame[k]);
    this.floors?.setMatrixAt(k, M);
    if (gone) this.ramps?.setMatrixAt(k, ZERO);
    else {
      _m2.makeScale(1, 1, mz).setPosition(this.laneX(k), 0, 0).premultiply(this.slabFrame[k]);
      this.ramps?.setMatrixAt(k, _m2);
    }
    if (this.floors) this.floors.instanceMatrix.needsUpdate = true;
    if (this.ramps) this.ramps.instanceMatrix.needsUpdate = true;
  }

  private slabVisual(k: number): void {
    if (this.m.kind === 'flat') {
      this.flatVisual(k);
      return;
    }
    const gone = this.slabState[k] === 2;
    const F = this.F;
    if (k === F) {
      if (this.roof) {
        if (gone) this.roof.visible = false;
        else {
          this.roof.visible = true;
          this.roof.matrix.copy(this.slabFrame[k]);
          this.roof.matrixWorldNeedsUpdate = true;
        }
      }
      return;
    }
    const M = gone ? ZERO : _m.makeRotationY(helixRot(k)).premultiply(this.slabFrame[k]);
    this.ramps?.setMatrixAt(k, M);
    this.glow?.setMatrixAt(k, M);
    if (k >= 1) {
      this.floors?.setMatrixAt(k - 1, M);
      this.glass?.setMatrixAt(k - 1, M);
    }
    if (this.rails) {
      for (let j = 0; j < HX.rail.n; j++) {
        const id = k * HX.rail.n + j;
        if (gone || this.railBroken[id]) {
          this.rails.setMatrixAt(id, ZERO);
          continue;
        }
        const t = j * 30 * DEG;
        _m2.makeRotationY(-t).setPosition(0, rampY(t), 0).premultiply(M);
        this.rails.setMatrixAt(id, _m2);
      }
      this.rails.instanceMatrix.needsUpdate = true;
    }
    for (const im of [this.ramps, this.glow, this.floors, this.glass]) if (im) im.instanceMatrix.needsUpdate = true;
  }

  private ringVisual(k: number, s: number): void {
    const im = this.cols;
    if (!im) return;
    const ri = (k - 1) * 4 + s;
    const gone = this.ringGone[ri] === 1;
    const r = this.m.rings[s];
    const F = this.ringFrame[ri];
    for (let c = 0; c < this.colsPer; c++) {
      const id = ri * this.colsPer + c;
      if (gone || c * 2 >= r.cols.length) {
        im.setMatrixAt(id, ZERO);
        continue;
      }
      _m3.makeTranslation(r.cols[c * 2] - r.cx, 0, r.cols[c * 2 + 1] - r.cz).premultiply(F);
      im.setMatrixAt(id, _m3);
    }
    im.instanceMatrix.needsUpdate = true;
  }

  // ─────────────────────────────── D03 ───────────────────────────────

  private register(): void {
    const col = this.ctx.collapse;
    if (!col) return;
    const segs: SegmentDef[] = [];
    const links: LinkDef[] = [];
    const m = this.m;
    const rp = this.root.position;
    const write = (i: number, mm: THREE.Matrix4 | null): void => this.write(i, mm);
    const slabMass = m.kind === 'helix' ? 1.7e6 : 0.6e6;
    for (let k = 0; k <= this.F; k++) {
      const f = this.restFrame[k];
      segs.push({
        center: new THREE.Vector3().setFromMatrixPosition(f).add(rp),
        half: new THREE.Vector3(m.hx, this.slabTop, m.hz),
        quat: this.qYaw.clone(),
        mass: slabMass, hp: k === 0 ? Infinity : 6000, material: 'concrete', write,
      });
    }
    const hy = (m.floorH - m.slabT) / 2;
    for (let k = 1; k <= this.F; k++)
      for (let s = 0; s < 4; s++) {
        const r = m.rings[s];
        segs.push({
          center: new THREE.Vector3().setFromMatrixPosition(this.ringFrame[(k - 1) * 4 + s]).add(rp),
          half: new THREE.Vector3(r.hx, hy, r.hz),
          quat: this.qYaw.clone(),
          mass: 16000 * (r.cols.length / 2), hp: PARKING.ringHp, material: 'concrete', write,
        });
      }
    links.push({ a: -1, b: 0, strength: 1 });
    for (let k = 1; k <= this.F; k++)
      for (let s = 0; s < 4; s++) {
        const ri = this.ringIndex(k, s);
        links.push({ a: k - 1, b: ri, strength: 1 });
        links.push({ a: ri, b: k, strength: 0.25 });
      }
    try {
      this.handle = col.register({
        name: m.name, kind: 'building', segments: segs, links, stageDelay: [PARKING.stageDelay[0], PARKING.stageDelay[1]],
        // kinematic: a rigid block would be a SOLID box of ring volumes (the floors are mostly air: riders inside
        // would be flung out); landed pieces still get D03's colliders
        mode: 'kinematic', color: 0xcbc4ba, debrisLook: 'concrete', group: `parking:${m.id}`, riders: true,
        onFall: (members) => this.onFall(members),
        onLand: (p, e) => this.onLand(p, e),
        onRestore: () => this.restoreAll(),
        landPose: (i, pos, q, drop) => this.landPose(i, pos, q, drop),
      });
    } catch (err) {
      reportError('[parking] D03 register failed', err);
    }
  }

  /** D03 hands a segment frame (LOCAL) or null. */
  private write(i: number, mm: THREE.Matrix4 | null): void {
    if (i <= this.F) {
      const k = i;
      if (!mm) {
        if (this.slabState[k] !== 2) {
          this.slabState[k] = 2;
          this.goneQ.push(k);
          this.slabVisual(k);
        }
        return;
      }
      const f = this.slabFrame[k];
      f.copy(mm);
      f.elements[12] -= this.root.position.x;
      f.elements[13] -= this.root.position.y;
      f.elements[14] -= this.root.position.z;
      const now = this.sys.time;
      const e = f.elements;
      if (this.lastT[k] >= 0 && now > this.lastT[k] + 1e-4) {
        const dtw = now - this.lastT[k];
        this.slabVel[k * 3] = (e[12] - this.lastP[k * 3]) / dtw;
        this.slabVel[k * 3 + 1] = (e[13] - this.lastP[k * 3 + 1]) / dtw;
        this.slabVel[k * 3 + 2] = (e[14] - this.lastP[k * 3 + 2]) / dtw;
      }
      this.lastP[k * 3] = e[12];
      this.lastP[k * 3 + 1] = e[13];
      this.lastP[k * 3 + 2] = e[14];
      this.lastT[k] = now;
      const r = this.restFrame[k].elements;
      let same = true;
      for (let q = 0; q < 16 && same; q++) if (Math.abs(e[q] - r[q]) > 1e-3) same = false;
      this.slabState[k] = same ? 0 : 1;
      if (same) this.slabVel.fill(0, k * 3, k * 3 + 3);
      this.slabVisual(k);
      this.sys.cars.floorMoved(this, k);
      return;
    }
    const ri = i - this.F - 1;
    const k = Math.floor(ri / 4) + 1, s = ri % 4;
    if (!mm) {
      this.ringGone[ri] = 1;
    } else {
      this.ringGone[ri] = 0;
      const f = this.ringFrame[ri];
      f.copy(mm);
      f.elements[12] -= this.root.position.x;
      f.elements[13] -= this.root.position.y;
      f.elements[14] -= this.root.position.z;
    }
    this.ringVisual(k, s);
  }

  private onFall(members: number[]): void {
    let lo = Infinity, n = 0;
    for (const i of members) {
      if (i > this.F) continue;
      n++;
      lo = Math.min(lo, i);
      this.floorsDown.add(i);
      // the parked cars on a falling floor: headlights snap on
      for (let c = this.floorStart[i]; c < this.floorStart[i + 1]; c++) this.sys.cars.setState(c, ST_LIGHTS | ST_FLASH, 0);
    }
    if (!n) return;
    this.falling += n;
    this.sys.alarm.trigger(this, 'fall');
    if (this.elevator && this.elevator.state !== 'broken') {
      if (this.elevator.y >= lo * this.m.floorH - 4) this.elevator.wreck();
      else this.elevator.state = 'broken'; // out of service: the shaft above is gone
    }
    this.ctx.events.emit('parking.fall', { deck: this.m.id, floor: lo, floors: n });
  }

  private onLand(p: THREE.Vector3, energy: number): void {
    this.ctx.fx.dust(p, Math.min(4, 1 + energy / 40), 0xc9c0b2);
    this.sys.sound.crunch(p, Math.min(1, 0.4 + energy / 200));
  }

  /** Pancake: a slab that came straight down stacks on the pile (0.9 m per floor); its rings are buried. */
  private landPose(i: number, pos: THREE.Vector3, q: THREE.Quaternion, drop: boolean): void {
    if (!drop) return;
    if (!Number.isFinite(this.pileTop)) this.pileTop = this.ctx.world.groundHeightAt(this.root.position.x, this.root.position.z);
    if (i <= this.F) {
      // keep the heading, lose the tilt (± a little)
      _v.set(0, 0, 1).applyQuaternion(q);
      const yaw = Math.atan2(_v.x, _v.z);
      q.setFromAxisAngle(_up, yaw);
      _q.setFromAxisAngle(_v.set(Math.random() - 0.5, 0, Math.random() - 0.5).normalize(), (Math.random() - 0.5) * 0.06);
      q.premultiply(_q);
      pos.y = this.pileTop + this.slabTop + 0.05;
      this.pileTop += this.m.slabT + 0.55;
      pos.x = this.root.position.x + (pos.x - this.root.position.x) * 0.15;
      pos.z = this.root.position.z + (pos.z - this.root.position.z) * 0.15;
      this.pancake[i] = 1;
    } else {
      pos.y = this.pileTop - 1.6;
    }
  }

  /** D01 restore / parking reset: every floor back, cars re-parked, rails, elevator. */
  restoreAll(): void {
    for (let k = 0; k <= this.F; k++) {
      this.slabFrame[k].copy(this.restFrame[k]);
      this.slabState[k] = 0;
      this.slabVisual(k);
    }
    this.slabVel.fill(0);
    this.lastT.fill(-1);
    this.pancake.fill(0);
    this.goneQ.length = 0;
    this.floorsDown.clear();
    this.falling = 0;
    this.pileTop = NaN;
    this.railBroken.fill(0);
    for (const c of this.railCol) {
      try {
        c?.setEnabled(true);
      } catch {
        /* gone */
      }
    }
    for (let k = 0; k <= this.F; k++) this.slabVisual(k);
    this.sys.cars.reparkDeck(this);
    this.elevator?.restore();
    this.poured = 0;
    this.armBroken.fill(0);
    this.armVisuals();
  }

  /** `parking reset`: the structure (D03) and everything else. */
  reset(): void {
    try {
      this.handle?.restore();
    } catch {
      /* gone */
    }
    this.restoreAll();
    // rings: D03 re-writes restored segments; make sure the visuals are back even without D03
    this.ringGone.fill(0);
    for (let k = 1; k <= this.F; k++) for (let s = 0; s < 4; s++) this.ringVisual(k, s);
  }

  /** Charges on floor k's column ring: sides break `stagger` s apart; `keep` = a side left standing (topple) or -1. */
  charge(k: number, keep: number, stagger: number): void {
    const h = this.handle;
    if (!h) return;
    const order = [0, 1, 2, 3].filter((s) => s !== keep);
    order.forEach((s, n) => {
      this.sys.later(n * stagger, () => {
        const ri = this.ringIndex(k, s);
        if (!h.alive(ri)) return;
        const r = this.m.rings[s];
        rot(this.m.yaw, r.cx * 1.35, r.cz * 1.35, _fxp, (k - 1) * this.m.floorH + 1.6).add(this.root.position);
        this.ctx.fx.blast?.({ position: _fxp.clone(), radius: 7, fireball: 5, tier: 'medium', impulse: 6, damage: false, source: 'parking.charge' });
        try {
          h.breakSegment(ri);
        } catch (err) {
          reportError('[parking] charge failed', err);
        }
      });
    });
  }

  /** Nearest ring side to a LOCAL point (keep it: the tower leans away). */
  sideNearest(x: number, z: number): number {
    this.toDeck(x, 0, z, _p);
    let best = 0, bd = Infinity;
    this.m.rings.forEach((r, s) => {
      const d = (r.cx - _p.x) ** 2 + (r.cz - _p.z) ** 2;
      if (d < bd) (bd = d), (best = s);
    });
    return best;
  }

  // ─────────────────────────────── colliders ───────────────────────────────

  private ensureColliders(): void {
    if (this.collidersOn || this.colJob) return;
    const w = this.ctx.physics.world;
    if (!w) return;
    this.colJob = true;
    this.colStep = 0;
    this.segCols = [];
    for (let i = 0; i < this.nSeg; i++) this.segCols.push([]);
    this.railCol = new Array((this.F + 1) * HX.rail.n).fill(null);
    try {
      this.body = w.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(this.root.position.x, this.root.position.y, this.root.position.z));
    } catch (err) {
      reportError('[parking] collider body failed', err);
      this.colJob = false;
      return;
    }
    const total = this.F + 1 + this.F * 4 + 1;
    this.ctx.tasks.enqueue(`parking.${this.m.id}`, () => {
      if (!this.colJob) return true;
      for (let n = 0; n < 24 && this.colStep < total; n++, this.colStep++) {
        try {
          this.colliderStep(this.colStep);
        } catch (err) {
          reportError('[parking] collider step failed', err);
        }
      }
      if (this.colStep < total) return false;
      this.colJob = false;
      this.collidersOn = true;
      const h = this.handle;
      if (h?.bindColliders) for (let i = 0; i < this.nSeg; i++) if (this.segCols[i].length) h.bindColliders(i, this.segCols[i]);
      return true;
    }, 1);
  }

  private tag(c: RAPIER_T.Collider, seg: number, kind: 'slab' | 'col' | 'rail' | 'lift'): void {
    this.ctx.physics.tag(c, { kind: 'building', material: kind === 'rail' ? 'metal' : 'concrete', data: { parking: this.m.id, seg, part: kind } });
  }

  private trimesh(t: TB, x: number, y: number, z: number, ry: number, seg: number): void {
    const w = this.ctx.physics.world;
    if (!w || !this.body || t.empty) return;
    _q.setFromAxisAngle(_up, ry);
    const c = w.createCollider(
      RAPIER.ColliderDesc.trimesh(new Float32Array(t.v), new Uint32Array(t.i)).setTranslation(x, y, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.9).setCollisionGroups(groups(G.WORLD, G.ALL)),
      this.body,
    );
    this.tag(c, seg, 'slab');
    if (seg >= 0) this.segCols[seg].push(c.handle);
  }

  private cuboid(hx: number, hy: number, hz: number, x: number, y: number, z: number, ry: number, seg: number, kind: 'col' | 'rail' | 'slab'): RAPIER_T.Collider | null {
    const w = this.ctx.physics.world;
    if (!w || !this.body) return null;
    _q.setFromAxisAngle(_up, ry);
    const c = w.createCollider(
      RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }).setFriction(0.8).setCollisionGroups(groups(G.WORLD, G.ALL)),
      this.body,
    );
    this.tag(c, seg, kind);
    if (seg >= 0) this.segCols[seg].push(c.handle);
    return c;
  }

  private flatColliderStep(step: number): void {
    const F = this.F, yaw = this.m.yaw, m = this.m;
    if (step > F) return;
    const k = step;
    const mz = k % 2 === 0 ? 1 : -1;
    const cy = k * m.floorH - this.slabTop;
    const sl = flatSlabTrimesh(m, mz, k === F);
    if (k === F && m.jump) {
      const t = new TBc();
      kickerGeo(null, t, m);
      // mirror the kicker with the roof
      for (let q = 2; q < t.v.length; q += 3) t.v[q] *= mz;
      const n = sl.v.length / 3;
      sl.v.push(...t.v);
      for (const ix of t.i) sl.i.push(ix + n);
    }
    this.trimesh(sl, 0, cy, 0, yaw, k);
    if (k < F) {
      rot(yaw, this.laneX(k), 0, _p, cy);
      this.trimesh(flatRampTrimesh(m, mz), _p.x, _p.y, _p.z, yaw, k);
    }
  }

  private colliderStep(step: number): void {
    const F = this.F, yaw = this.m.yaw, m = this.m;
    if (m.kind === 'flat' && step <= F) {
      this.flatColliderStep(step);
      return;
    }
    if (m.kind === 'flat' && step > F + F * 4) return;
    if (step <= F) {
      const k = step;
      const cy = k * m.floorH - this.slabTop;
      if (k === F) {
        this.trimesh(roofTrimesh(), 0, cy, 0, yaw, k);
        this.hatchCol = this.cuboid(4.2, 0.12, 4.2, 0, k * m.floorH - 0.12, 0, yaw, -1, 'slab');
        this.hatch(!this.elevator || this.elevator.state !== 'top');
        return;
      }
      const ry = yaw + helixRot(k);
      this.trimesh(slabTrimesh(k), 0, cy, 0, ry, k);
      // cable rail sections
      const span = 30 * DEG;
      for (let j = 0; j < HX.rail.n; j++) {
        const tm = j * span + span / 2;
        const lx = HX.rail.r * Math.cos(tm), lz = HX.rail.r * Math.sin(tm);
        rot(ry, lx, lz, _p, cy + rampY(tm) + 0.55);
        const c = this.cuboid(0.07, 0.55, HX.rail.r * Math.sin(span / 2), _p.x, _p.y, _p.z, ry - tm, k, 'rail');
        this.railCol[k * HX.rail.n + j] = c;
        if (c && this.railBroken[k * HX.rail.n + j]) c.setEnabled(false);
      }
      return;
    }
    if (step <= F + F * 4) {
      const ri = step - F - 1;
      const k = Math.floor(ri / 4) + 1, s = ri % 4;
      const r = m.rings[s];
      const cy = (k - 1) * m.floorH + (m.floorH - m.slabT) / 2;
      const seg = this.ringIndex(k, s);
      for (let c = 0; c < r.solid; c++) {
        rot(yaw, r.cols[c * 2], r.cols[c * 2 + 1], _p, cy);
        const hc = m.kind === 'helix' ? HX.col / 2 : 0.25;
        this.cuboid(hc, (m.floorH - m.slabT) / 2, hc, _p.x, _p.y, _p.z, yaw, seg, 'col');
      }
      return;
    }
    // kiosks (static, not part of the structure)
    for (const k of this.kiosks()) {
      rot(yaw, k.x, k.z, _p, 1.9);
      this.cuboid(3.4, 1.9, 3.4, _p.x, _p.y, _p.z, yaw + k.yaw, -1, 'slab');
    }
  }

  private clearColliders(): void {
    this.colJob = false;
    this.ctx.tasks.cancel(`parking.${this.m.id}`);
    if (this.body) {
      try {
        this.ctx.physics.removeBody(this.body);
      } catch {
        /* gone */
      }
    }
    this.body = null;
    this.hatchCol = null;
    this.railCol = [];
    this.collidersOn = false;
  }

  /** Roof hatch over the shaft (on while the platform is away from the roof). */
  hatch(on: boolean): void {
    try {
      this.hatchCol?.setEnabled(on);
    } catch {
      /* gone */
    }
  }

  // ─────────────────────────────── queries ───────────────────────────────

  /** Deck-relative height of what is under a deck-relative point: an intact floor (inside the footprint) or the ground. */
  landBelow(x: number, y: number, z: number): number {
    rot(-this.m.yaw, x, z, _v);
    const inside = this.m.kind === 'helix' ? _v.x * _v.x + _v.z * _v.z < HX.rOut * HX.rOut : Math.abs(_v.x) < this.m.W / 2 && Math.abs(_v.z) < this.m.D / 2;
    const g = this.ctx.world.groundHeightAt(x + this.root.position.x, z + this.root.position.z) - this.root.position.y;
    if (!inside) return g;
    let best = g;
    for (let k = this.F; k >= 1; k--) {
      if (this.slabState[k] !== 0) continue;
      const top = k * this.m.floorH;
      if (top <= y + 0.3) {
        best = Math.max(best, top);
        break;
      }
    }
    if (Number.isFinite(this.pileTop)) best = Math.max(best, this.pileTop - this.root.position.y);
    return best;
  }

  // ─────────────────────────────── per frame ───────────────────────────────

  update(dt: number): void {
    const f = this.ctx.control?.active?.focus;
    this.distT -= dt;
    if (this.distT <= 0 && f) {
      this.distT = 0.5;
      this.dist = Math.sqrt((f.x - this.root.position.x) ** 2 + (f.z - this.root.position.z) ** 2);
      // Vertigo (the start city) keeps its colliders for the session: teleports onto the roof / the lift land on them
      const keep = this.m.id === 'vertigo';
      if (keep || this.dist < PARKING.colliderR) this.ensureColliders();
      else if (this.dist > PARKING.colliderR + 150 && (this.collidersOn || this.colJob) && !this.falling) this.clearColliders();
    }
    // floors that burst (null write): their cars are flung
    while (this.goneQ.length) {
      const k = this.goneQ.pop()!;
      for (let i = this.floorStart[k]; i < this.floorStart[k + 1]; i++) if (this.sys.cars.mode[i] === 0) this.sys.cars.release(this, i, 9);
    }
    if (this.floorsDown.size) this.pour(dt);
    this.elevator?.update();
  }

  /** Tilted floors slide their cars; a vertical drop crushes the floors below as it passes (pancake). */
  private pour(dt: number): void {
    const cars = this.sys.cars;
    const cosTilt = Math.cos(8 * DEG);
    let lowDrop = -1;
    for (const k of this.floorsDown) {
      if (this.slabState[k] === 2) continue;
      const e = this.slabFrame[k].elements;
      if (this.pancake[k] === 1) {
        this.pancake[k] = 2;
        cars.crushFloor(this, k, (i) => this.burn(i));
        continue;
      }
      if (this.pancake[k] === 2) continue;
      if (e[5] < cosTilt) {
        if (cars.slideFloor(this, k, dt) === 0) this.floorsDown.delete(k);
      } else if (e[5] > 0.9995 && e[13] < this.restFrame[k].elements[13] - 0.6) {
        if (lowDrop < 0 || k < lowDrop) lowDrop = k;
      }
    }
    // pancake cascade: the dropping block crushes the next intact floor (and its columns) as it reaches it
    if (lowDrop > 1 && this.handle) {
      let j = lowDrop - 1;
      while (j >= 1 && (this.slabState[j] !== 0 || this.pancake[j] === 3)) j--;
      if (j >= 1 && this.slabFrame[lowDrop].elements[13] < this.restFrame[j].elements[13] + this.m.floorH * 0.45) {
        const h = this.handle;
        try {
          for (let s = 0; s < 4; s++) if (h.alive(this.ringIndex(j + 1, s))) h.breakSegment(this.ringIndex(j + 1, s));
          if (h.alive(j)) h.breakSegment(j);
          for (let s = 0; s < 4; s++) if (h.alive(this.ringIndex(j, s))) h.breakSegment(this.ringIndex(j, s));
        } catch (err) {
          reportError('[parking] pancake failed', err);
        }
        this.pancake[j] = 3;
        rot(0, 0, 0, _fxp, j * this.m.floorH).add(this.root.position);
        this.ctx.fx.dust(_fxp, 3, 0xc9c0b2);
        this.sys.sound.crunch(_fxp, 1);
      }
    }
  }

  /** A crushed car on a pancaked floor catches fire. */
  private burn(i: number): void {
    if (this.sys.fires >= 3 && !this.ctx.fire) return;
    this.sys.cars.carPos(this, i, _p);
    this.toLocal(_p, _hit);
    if (this.ctx.fire) this.ctx.fire.ignite(_hit, 3, 0.8);
    else if (this.ctx.fx.fuelFire) {
      this.sys.fires++;
      this.ctx.fx.fuelFire({ position: _hit.clone(), size: 3, duration: 25, onWater: false });
      this.sys.later(25, () => this.sys.fires--);
    }
  }

  // ─────────────────────────────── fixed step: rails, roof jump, elevator ───────────────────────────────

  fixedUpdate(dt: number): void {
    this.elevator?.fixedUpdate(dt);
    if (this.dist > 200 || this.ctx.game.mode !== 'car') {
      this.launchT = -1;
      return;
    }
    const v = this.ctx.vehicle;
    const ch = v?.chassis;
    if (!ch) return;
    const t = ch.translation(_rt);
    const lv = ch.linvel(_rv);
    this.toDeck(t.x, t.y, t.z, _p);
    rot(-this.m.yaw, lv.x, lv.z, _v, lv.y);
    const r = Math.sqrt(_p.x * _p.x + _p.z * _p.z);
    // cable rails: a car heading out fast punches through (the collider goes before the contact)
    if (this.m.kind === 'helix' && this.collidersOn && r > HX.rail.r - 2.5 && r < HX.rail.r + 0.5) {
      const vr = (_v.x * _p.x + _v.z * _p.z) / Math.max(1e-3, r);
      if (vr > PARKING.railBreak && r + vr * dt * 4 > HX.rail.r - 1.1) this.breakRailAt(_p, r, vr);
    }
    if (this.armBroken.length && _p.y < 4) this.armCheck(_p, Math.sqrt(_v.x * _v.x + _v.z * _v.z));
    if (this.m.jump && this.m.kind === 'helix') this.jumpAssist(dt, ch, _p, _v, r);
  }

  private breakRailAt(p: THREE.Vector3, r: number, vr: number): void {
    const a = Math.atan2(p.z, p.x);
    for (let k = Math.max(0, Math.floor(p.y / this.m.floorH) - 1); k <= Math.min(this.F - 1, Math.floor(p.y / this.m.floorH) + 1); k++) {
      if (this.slabState[k] !== 0) continue;
      let t = (a + helixRot(k)) % (Math.PI * 2);
      if (t < 0) t += Math.PI * 2;
      if (t > HX.sweep) continue;
      const y = k * this.m.floorH + (this.m.floorH * t) / HX.sweep;
      if (Math.abs(p.y - y) > 1.6) continue;
      const j = Math.min(HX.rail.n - 1, Math.floor(t / (30 * DEG)));
      const id = k * HX.rail.n + j;
      if (this.railBroken[id]) return;
      this.railBroken[id] = 1;
      try {
        this.railCol[id]?.setEnabled(false);
      } catch {
        /* gone */
      }
      this.slabVisual(k);
      rot(this.m.yaw, p.x * (HX.rail.r / r), p.z * (HX.rail.r / r), _fxp, p.y + 0.6).add(this.root.position);
      rot(this.m.yaw, p.x / r, p.z / r, _fxn);
      this.ctx.fx.sparks(_fxp, _fxn, Math.min(1, vr / 20));
      this.ctx.fx.debrisBurst?.({ position: _fxp.clone(), velocity: _fxn.clone().multiplyScalar(vr * 0.6), count: 8, size: 0.25, kind: 'metal' });
      this.sys.sound.snap(_fxp);
      this.sys.alarm.trigger(this, 'rail');
      return;
    }
  }

  /** Roof ski jump: catapult on the run-up (gas held), then a gentle aim assist toward the target tower. */
  private jumpAssist(dt: number, ch: RAPIER_T.RigidBody, p: THREE.Vector3, v: THREE.Vector3, _r: number): void {
    const roofY = this.F * this.m.floorH;
    if (this.slabState[this.F] !== 0) return;
    const ux = Math.cos(HX.doorR), uz = Math.sin(HX.doorR);
    const s = p.x * ux + p.z * uz, l = -p.x * uz + p.z * ux;
    const J = PARKING.jump;
    const mass = ch.mass();
    if (s > 1 && s < JUMP_LIP_S + 0.5 && Math.abs(l) < HX.jumpW / 2 + 0.6 && Math.abs(p.y - (roofY + jumpH(s))) < 2.2) {
      const fwd = v.x * ux + v.z * uz;
      const thr = this.ctx.vehicle.state.throttle;
      if (fwd > 1 && (thr > 0.05 || fwd > 8) && fwd < J.speed) {
        const dv = Math.min(J.speed - fwd, J.accel * dt);
        rot(this.m.yaw, ux, uz, _fxn);
        _imp.x = _fxn.x * dv * mass;
        _imp.y = 0;
        _imp.z = _fxn.z * dv * mass;
        ch.applyImpulse(_imp, true);
        // keep it straight on the deck
        const dl = -(-v.x * uz + v.z * ux);
        rot(this.m.yaw, -uz, ux, _fxn);
        const k = Math.max(-4 * dt, Math.min(4 * dt, dl * 0.5));
        _imp.x = _fxn.x * k * mass;
        _imp.z = _fxn.z * k * mass;
        ch.applyImpulse(_imp, true);
      }
      if (s > JUMP_LIP_S - 2 && fwd > 15) {
        if (this.launchT < 0) {
          this.launches++;
          this.ctx.events.emit('parking.launch', { deck: this.m.id, speed: fwd });
          this.ctx.events.emit('toast', { text: `🏙️ Vertigo launch · ${Math.round(fwd * 3.6)} km/h` });
        }
        this.launchT = 0;
      }
      return;
    }
    if (this.launchT < 0 || !Number.isFinite(this.m.tx)) return;
    this.launchT += dt;
    const air = this.ctx.vehicle.state.airborne;
    if (this.launchT > PARKING.jump.assistS || (!air && this.launchT > 0.6)) {
      this.launchT = -1;
      return;
    }
    // aim: horizontal velocity that reaches the target top when falling to its height
    const t = ch.translation(_rt);
    const lv = ch.linvel(_rv);
    const o = this.ctx.origin.offset;
    const tx = this.m.tx - o.x, tz = this.m.tz - o.z, ty = this.m.ty;
    const dy = t.y - ty;
    const g = 9.81;
    const T = (lv.y + Math.sqrt(Math.max(0, lv.y * lv.y + 2 * g * Math.max(0.5, dy)))) / g;
    if (T < 0.35) return;
    const wx = (tx - t.x) / T, wz = (tz - t.z) / T;
    const ax = Math.max(-J.assist, Math.min(J.assist, (wx - lv.x) * 1.5)), az = Math.max(-J.assist, Math.min(J.assist, (wz - lv.z) * 1.5));
    const al = Math.sqrt(ax * ax + az * az);
    const sc = al > J.assist ? J.assist / al : 1;
    _imp.x = ax * sc * dt * mass;
    _imp.y = 0;
    _imp.z = az * sc * dt * mass;
    ch.applyImpulse(_imp, true);
  }
}
