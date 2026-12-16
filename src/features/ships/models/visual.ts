import * as THREE from 'three';
import type { BreakJoint } from '../../../plane/types';
import type { DeckRegion, HullTable, ShipPartInfo, ShipProp, ShipSpec, ShipTypeId, ShipVisual } from '../types';
import { addUpdateRange, setUpdateRange } from '../../../core/nogc';
import { buildCapGeometry, capMaterial } from './caps';
import { NPART, createShipGlowMaterial, createShipMaterial, makeShipUniforms, type ShipGlowMaterial, type ShipUniforms } from './material';
import type { ShipTemplate } from './template';
import { leakWatch } from '../../../core/leakWatch';

/** Shared resources a visual borrows from the factory (never disposed by a visual). */
export interface VisualShared {
  cargoMat: THREE.Material;
  boxGeo: THREE.BufferGeometry;
  carGeo: THREE.BufferGeometry;
}

export interface VisualOpts {
  /** LOD distances (m): lod0 below a, lod1 below b */
  lod0: number;
  lod1: number;
  /** container tiers drawn (phones / low: 3) */
  tiers: number;
  /** window pattern seed (per ship instance) */
  seed: number;
}

/**
 * SH01 · one ship on screen: the template's 3 merged LOD meshes (one draw each, one visible), per-ship material
 * (part hide / soot / surfaces: radar spin, bow visor, stern ramp), nav-light glows, instanced containers per hold
 * (children of the root: a broken section takes its boxes along in SH03) and the ferry's vehicles.
 */
export class ShipVisualImpl implements ShipVisual {
  readonly type: ShipTypeId;
  readonly spec: ShipSpec;
  readonly root = new THREE.Group();
  readonly parts: ShipPartInfo[];
  readonly joints: BreakJoint[];
  readonly hull: HullTable;
  readonly waterlineY: number;
  readonly propellers: ShipProp[];
  readonly rudders: THREE.Vector3[];
  readonly bowThruster: THREE.Vector3 | null;
  readonly boardPoints: THREE.Vector3[];
  readonly helmEye: THREE.Vector3;
  readonly funnels: THREE.Vector3[];
  readonly deckRegions: DeckRegion[];
  lod: 0 | 1 | 2 = 2;
  private meshes: THREE.Mesh[] = [];
  private U: ShipUniforms;
  private mat: THREE.MeshStandardMaterial;
  private glow: { mesh: THREE.Mesh; m: ShipGlowMaterial } | null = null;
  private cargo: { mesh: THREE.InstancedMesh; part: number }[] = [];
  private vehicles: THREE.InstancedMesh | null = null;
  private lights: 'auto' | 'on' | 'off' = 'auto';
  private radarT = 0;
  private surfIdx = new Map<number, number>();
  private caps = new Map<string, THREE.Mesh>();
  private disposed = false;
  /** boxes dropped over the side since the last repair (SH03-b spill) */
  private boxesOut = 0;

  constructor(readonly tpl: ShipTemplate, shared: VisualShared, private opts: VisualOpts) {
    this.type = tpl.type;
    this.spec = tpl.spec;
    this.hull = tpl.hull;
    this.waterlineY = tpl.waterlineY;
    this.root.name = `ship:${tpl.type}`;
    this.root.userData.owner = 'ships';
    this.U = makeShipUniforms(opts.seed % 997);
    this.mat = createShipMaterial(this.U);
    for (let l = 0; l < 3; l++) {
      const m = new THREE.Mesh(tpl.geo[l], this.mat);
      m.name = `ship:${tpl.type}:lod${l}`;
      m.castShadow = l < 2;
      m.receiveShadow = true;
      m.visible = false;
      m.matrixAutoUpdate = false;
      this.root.add(m);
      this.meshes.push(m);
    }
    // animated surfaces: pivots + axes
    tpl.pivots.forEach((p, i) => {
      if (i >= this.U.uSurfA.value.length) return;
      this.surfIdx.set(p.surf, p.surf - 1);
      const k = p.surf - 1;
      if (k < 0 || k >= this.U.uSurfA.value.length) return;
      this.U.uSurfA.value[k].set(p.axis.x, p.axis.y, p.axis.z, 0);
      this.U.uSurfP.value[k].set(p.p.x, p.p.y, p.p.z, 0);
    });
    if (tpl.glowGeo) {
      const m = createShipGlowMaterial();
      const mesh = new THREE.Mesh(tpl.glowGeo, m.mat);
      mesh.name = `ship:${tpl.type}:lights`;
      mesh.renderOrder = 3;
      mesh.matrixAutoUpdate = false;
      this.root.add(mesh);
      this.glow = { mesh, m };
    }
    for (const c of tpl.cargo) {
      const mesh = new THREE.InstancedMesh(shared.boxGeo, shared.cargoMat, c.count);
      mesh.instanceMatrix.array.set(c.matrices);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(c.colors.slice(), 3);
      let n = c.count;
      for (let i = 0; i < c.count; i++) if (c.tiers[i] >= opts.tiers) { n = i; break; }
      mesh.count = n;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.matrixAutoUpdate = false;
      mesh.name = `ship:${tpl.type}:boxes`;
      this.root.add(mesh);
      this.cargo.push({ mesh, part: c.part });
    }
    if (tpl.vehicles) {
      const v = tpl.vehicles;
      const mesh = new THREE.InstancedMesh(shared.carGeo, shared.cargoMat, v.count);
      mesh.instanceMatrix.array.set(v.matrices);
      mesh.instanceColor = new THREE.InstancedBufferAttribute(v.colors.slice(), 3);
      mesh.frustumCulled = false;
      mesh.matrixAutoUpdate = false;
      mesh.name = `ship:${tpl.type}:vehicles`;
      this.root.add(mesh);
      this.vehicles = mesh;
    }
    this.parts = tpl.parts.map((p) => {
      const o = new THREE.Group();
      o.name = `ship:${tpl.type}:${p.name}`;
      o.position.copy(p.boxCenter);
      this.root.add(o);
      return {
        name: p.name, kind: p.kind, index: p.index, object: o, mass: p.mass, com: p.com.clone(), boxCenter: p.boxCenter.clone(),
        halfExtents: p.halfExtents.clone(), z0: p.z0, z1: p.z1, compartments: p.compartments, fuelKg: p.fuelKg, oilKg: p.oilKg,
        ranges: [{ ...p.ranges[0] }, { ...p.ranges[1] }, { ...p.ranges[2] }],
      };
    });
    this.joints = tpl.joints.map((j) => ({ id: j.id, a: j.a, b: j.b, position: j.position.clone(), normal: j.normal.clone(), strength: j.strength }));
    this.propellers = tpl.props.map((p) => ({ position: p.position.clone(), radius: p.radius, side: p.side }));
    this.rudders = tpl.rudders.map((r) => r.clone());
    this.bowThruster = tpl.bowThruster ? tpl.bowThruster.clone() : null;
    this.boardPoints = tpl.boards.map((b) => b.clone());
    this.helmEye = tpl.helm.clone();
    this.funnels = tpl.funnels.map((f) => f.clone());
    this.deckRegions = tpl.regions.map((r) => ({ name: r.name, center: r.center.clone(), half: r.half.clone() }));
    this.setLod(2);
  }

  setLod(l: 0 | 1 | 2): void {
    this.lod = l;
    for (let i = 0; i < 3; i++) this.meshes[i].visible = i === l;
    const detail = l < 2;
    for (const c of this.cargo) c.mesh.visible = detail && !this.isHidden(c.part);
    if (this.vehicles) this.vehicles.visible = l === 0;
    if (this.glow) this.glow.mesh.visible = this.lights !== 'off';
  }

  lodForDistance(d: number): 0 | 1 | 2 {
    const cur = this.lod;
    const h = 1.08; // hysteresis
    const a = this.opts.lod0 * (cur === 0 ? h : 1 / h);
    const b = this.opts.lod1 * (cur <= 1 ? h : 1 / h);
    return d < a ? 0 : d < b ? 1 : 2;
  }

  private isHidden(part: number): boolean {
    if (part < 0) return false;
    return this.U.uPartOff.value[part >> 2].getComponent(part & 3) > 0.5;
  }

  setCharred(part: number, amount: number): void {
    if (part < 0 || part >= NPART) return;
    this.U.uChar.value[part >> 2].setComponent(part & 3, Math.max(0, Math.min(1, amount)));
  }

  setPartHidden(part: number, hidden: boolean): void {
    if (part < 0 || part >= NPART) return;
    this.U.uPartOff.value[part >> 2].setComponent(part & 3, hidden ? 1 : 0);
    for (const c of this.cargo) if (c.part === part) c.mesh.visible = !hidden && this.lod < 2;
  }

  /**
   * Torn cap of a hull joint (models/caps.ts): it closes whichever side of the joint is still shown (the stern piece
   * gets a cap looking forward, the bow piece one looking aft). Off removes it.
   */
  showBreak(jointId: string, on: boolean): void {
    const old = this.caps.get(jointId);
    if (old) {
      old.removeFromParent();
      old.geometry.dispose();
      this.caps.delete(jointId);
    }
    if (!on) return;
    const j = this.tpl.joints.find((x) => x.id === jointId);
    if (!j) return;
    const a = this.tpl.parts.findIndex((p) => p.name === j.a);
    const b = this.tpl.parts.findIndex((p) => p.name === j.b);
    const aOn = a >= 0 && !this.isHidden(a);
    const bOn = b >= 0 && !this.isHidden(b);
    if (aOn === bOn) return;
    this.addCap(jointId, j.position.z, aOn ? 1 : -1);
  }

  /** A torn cap at root-space z facing ±Z (split pieces). */
  addCap(key: string, zCut: number, facing: 1 | -1): void {
    const old = this.caps.get(key);
    if (old) {
      old.removeFromParent();
      old.geometry.dispose();
    }
    const m = new THREE.Mesh(buildCapGeometry(this.tpl, zCut, facing, this.opts.seed + this.caps.size * 31), capMaterial());
    m.name = `ship:${this.type}:cap`;
    m.castShadow = true;
    m.receiveShadow = true;
    this.root.add(m);
    this.caps.set(key, m);
  }

  private clearCaps(): void {
    for (const m of this.caps.values()) {
      m.removeFromParent();
      m.geometry.dispose();
    }
    this.caps.clear();
  }

  setLights(mode: 'auto' | 'on' | 'off'): void {
    this.lights = mode;
    if (this.glow) {
      this.glow.mesh.visible = mode !== 'off';
      this.glow.m.uOn.value.setScalar(mode === 'off' ? 0 : 1);
    }
  }

  /** SH03: the hotel lights (window lit share × k, 0 = dark): flicker as she floods, die as she goes. */
  setLit(k: number): void {
    this.U.uShip.value.y = Math.max(0, Math.min(1, k));
  }

  setSurface(name: 'visor' | 'ramp', open: number): void {
    const surf = name === 'visor' ? 3 : 4;
    const k = surf - 1;
    if (!this.surfIdx.has(surf)) return;
    const o = Math.max(0, Math.min(1, open));
    this.U.uSurfA.value[k].w = name === 'visor' ? -o * 0.95 : -o * 1.45;
  }

  /** SH03-b / SH05 spill: the container stacks, one InstancedMesh per hold part (index-aligned with `tpl.cargo`). */
  get holds(): readonly { readonly mesh: THREE.InstancedMesh; readonly part: number }[] {
    return this.cargo;
  }

  /** Box i of hold h is still aboard (drawn: below the tier cap, not dropped). */
  hasBox(h: number, i: number): boolean {
    const c = this.cargo[h];
    return !!c && i >= 0 && i < c.mesh.count && (c.mesh.instanceMatrix.array as Float32Array)[i * 16 + 15] !== 0;
  }

  /** It went over the side: box i of hold h is hidden (a zero matrix, one ranged upload). False = not aboard. */
  dropBox(h: number, i: number): boolean {
    if (!this.hasBox(h, i)) return false;
    const attr = this.cargo[h].mesh.instanceMatrix;
    (attr.array as Float32Array).fill(0, i * 16, i * 16 + 16);
    addUpdateRange(attr, i * 16, 16);
    this.boxesOut++;
    return true;
  }

  /** A split's twin visual: the boxes that already went over the side stay gone on it too (same template). */
  copyBoxesFrom(o: ShipVisualImpl): void {
    if (o === this || o.tpl !== this.tpl || !o.boxesOut) return;
    for (let h = 0; h < this.cargo.length && h < o.cargo.length; h++) {
      const attr = this.cargo[h].mesh.instanceMatrix;
      const src = o.cargo[h].mesh.instanceMatrix.array as Float32Array;
      (attr.array as Float32Array).set(src);
      setUpdateRange(attr, src.length);
    }
    this.boxesOut = o.boxesOut;
  }

  /** Every dropped box back in its slot (a reused / repaired visual). */
  private restoreBoxes(): void {
    if (!this.boxesOut) return;
    this.boxesOut = 0;
    for (let h = 0; h < this.cargo.length; h++) {
      const t = this.tpl.cargo[h];
      const attr = this.cargo[h].mesh.instanceMatrix;
      if (!t) continue;
      (attr.array as Float32Array).set(t.matrices);
      setUpdateRange(attr, t.matrices.length);
    }
  }

  repair(): void {
    this.clearCaps();
    this.restoreBoxes();
    this.U.uShip.value.y = 1;
    for (const v of this.U.uPartOff.value) v.set(0, 0, 0, 0);
    for (const v of this.U.uChar.value) v.set(0, 0, 0, 0);
    this.setLod(this.lod);
  }

  update(dt: number, camDist: number): void {
    if (this.disposed) return;
    const l = this.lodForDistance(camDist);
    if (l !== this.lod) this.setLod(l);
    // radar scanners
    this.radarT += dt;
    const A = this.U.uSurfA.value;
    if (this.surfIdx.has(1)) A[0].w = (this.radarT * 2.6) % (Math.PI * 2);
    if (this.surfIdx.has(2)) A[1].w = -(this.radarT * 3.4) % (Math.PI * 2);
  }

  /** LOD 0/1 meshes drawn this frame (perf + the far tier hand-off). */
  get visibleTris(): number {
    return this.tpl.tris[this.lod];
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    leakWatch.released(this);
    this.clearCaps();
    this.root.removeFromParent();
    this.mat.dispose();
    this.glow?.m.mat.dispose();
    for (const c of this.cargo) c.mesh.dispose();
    this.vehicles?.dispose();
  }
}
