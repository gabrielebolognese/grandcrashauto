import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import type { ShipFactory } from './models/ShipFactory';
import type { ShipTypeId } from './types';

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _y = new THREE.Vector3(0, 1, 0);

interface ImpRt {
  mesh: THREE.InstancedMesh;
  n: number;
  cap: number;
  range: { start: number; count: number };
}

/** Upload only the first `count` items: reuses one range object (three's addUpdateRange allocates per call). */
function uploadRange(a: THREE.BufferAttribute, range: { start: number; count: number }, count: number): void {
  range.start = 0;
  range.count = count;
  a.updateRanges.length = 0;
  a.updateRanges.push(range);
  a.needsUpdate = true;
}

/**
 * SH01 · the far tier and the wakes. Impostors: ONE InstancedMesh per type built from the type's merged LOD 2 (the
 * very mesh a near ship shows at that range: no pop on the swap), matrices rebuilt every frame from ABSOLUTE −
 * origin (meshes are `noOriginShift`; the ship material squashes + hazes them like the ocean). Wakes: ONE InstancedMesh
 * for every moving ship near or far (Kelvin V + churned centre strip in the shader).
 */
export class FarShips {
  private imp = new Map<ShipTypeId, ImpRt>();
  private wake: THREE.InstancedMesh;
  private wakeAttr: THREE.InstancedBufferAttribute;
  private wakeN = 0;
  private readonly wakeCap = 64;
  private wRange = { start: 0, count: 0 };
  private aRange = { start: 0, count: 0 };

  constructor(private ctx: GameContext, private factory: ShipFactory) {
    const geo = factory.wakeGeo.clone();
    this.wakeAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.wakeCap * 4), 4);
    this.wakeAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iWake', this.wakeAttr);
    const m = new THREE.InstancedMesh(geo, factory.wakeMat, this.wakeCap);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.count = 0;
    m.frustumCulled = false;
    m.matrixAutoUpdate = false;
    m.renderOrder = 2;
    m.name = 'ships:wakes';
    m.userData.noOriginShift = true;
    m.userData.owner = 'ships';
    ctx.engine.scene.add(m);
    this.wake = m;
  }

  private rt(type: ShipTypeId): ImpRt | null {
    let r = this.imp.get(type);
    if (r) return r;
    if (!this.factory.has(type)) return null;
    const tpl = this.factory.template(type);
    const cap = 48;
    const mesh = new THREE.InstancedMesh(tpl.geo[2], this.factory.impostorMat, cap);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.name = `ships:far:${type}`;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'ships';
    mesh.visible = false;
    this.ctx.engine.scene.add(mesh);
    r = { mesh, n: 0, cap, range: { start: 0, count: 0 } };
    this.imp.set(type, r);
    return r;
  }

  begin(): void {
    for (const r of this.imp.values()) r.n = 0;
    this.wakeN = 0;
  }

  /** One far ship at a LOCAL root position (y = water level − waterline) facing yaw. */
  put(type: ShipTypeId, x: number, y: number, z: number, yaw: number): boolean {
    const r = this.rt(type);
    if (!r || r.n >= r.cap) return false;
    _p.set(x, y, z);
    _q.setFromAxisAngle(_y, yaw);
    _s.set(1, 1, 1);
    _m.compose(_p, _q, _s);
    r.mesh.setMatrixAt(r.n++, _m);
    return true;
  }

  /**
   * A wake behind a ship: stern point (LOCAL, on the water), heading, length L, beam B, speed (m/s), stable phase.
   */
  wakeAt(x: number, y: number, z: number, yaw: number, L: number, B: number, v: number, phase: number): void {
    if (v < 0.4 || this.wakeN >= this.wakeCap) return;
    const len = Math.min(1500, L * 1.5 + v * 45);
    const endHalf = B / 2 + len * 0.195;
    const i = this.wakeN++;
    _p.set(x, y, z);
    _q.setFromAxisAngle(_y, yaw);
    _s.set(endHalf, 1, len);
    _m.compose(_p, _q, _s);
    this.wake.setMatrixAt(i, _m);
    const a = this.wakeAttr.array as Float32Array;
    a[i * 4] = Math.min(1, v / (L > 60 ? 7 : 11));
    a[i * 4 + 1] = len;
    a[i * 4 + 2] = phase;
    a[i * 4 + 3] = B / 2 / endHalf;
  }

  end(): void {
    for (const r of this.imp.values()) {
      const m = r.mesh;
      m.count = r.n;
      m.visible = r.n > 0;
      if (r.n > 0) uploadRange(m.instanceMatrix, r.range, r.n * 16);
    }
    const w = this.wake;
    w.count = this.wakeN;
    w.visible = this.wakeN > 0;
    if (this.wakeN > 0) {
      uploadRange(w.instanceMatrix, this.wRange, this.wakeN * 16);
      uploadRange(this.wakeAttr, this.aRange, this.wakeN * 4);
    }
  }

  /** Far instances drawn (per type), wakes drawn. */
  counts(): { far: number; wakes: number; draws: number; tris: number } {
    let far = 0;
    let draws = 0;
    let tris = 0;
    for (const [type, r] of this.imp) {
      far += r.n;
      if (r.n > 0) {
        draws++;
        tris += r.n * (this.factory.template(type).tris[2] ?? 0);
      }
    }
    if (this.wakeN > 0) draws++;
    return { far, wakes: this.wakeN, draws, tris };
  }

  dispose(): void {
    for (const r of this.imp.values()) {
      r.mesh.removeFromParent();
      r.mesh.dispose();
    }
    this.imp.clear();
    this.wake.removeFromParent();
    this.wake.geometry.dispose();
    this.wake.dispose();
  }
}
