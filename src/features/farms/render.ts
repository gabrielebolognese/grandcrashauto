import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { patchChainMaterial } from '../chain/farMaterial';
import * as M from './models';

/**
 * S03 · ONE BatchedMesh (a single multi-draw call) for every building part of every loaded farm: barn wall / gable /
 * roof sections, silo segments + roofs, house floors / roof / porch, shed walls / roof / columns, windmill tower /
 * head / rotor, troughs, lamps, coops, parked machines, and the far LOD shapes. Shared vertex-coloured material on
 * W04's far squash + haze (chain sites' patch), per-instance colour = tint × char. The root is a top-level group
 * (core shifts it with the floating origin); instance matrices are root-relative and rebased beyond 4 km.
 */

export const GEO_NAMES = [
  'barnWall', 'barnWallDoor', 'barnGable', 'barnRoof', 'siloSeg', 'siloRoof', 'houseGF', 'houseUF', 'houseRoof', 'porch',
  'shedWall24', 'shedWall12', 'shedRoof', 'shedCols', 'millSeg0', 'millSeg1', 'millHead', 'millRotor', 'trough', 'lamp',
  'coop', 'tractorG', 'tractorR', 'combine', 'lodBarn', 'lodSilo', 'lodHouse', 'lodShed',
] as const;
export type GeoName = (typeof GEO_NAMES)[number];

function makeGeo(n: GeoName): THREE.BufferGeometry {
  switch (n) {
    case 'barnWall': return M.barnWall(false);
    case 'barnWallDoor': return M.barnWall(true);
    case 'barnGable': return M.barnGable();
    case 'barnRoof': return M.barnRoof();
    case 'siloSeg': return M.siloSegment();
    case 'siloRoof': return M.siloRoof();
    case 'houseGF': return M.houseFloor(true);
    case 'houseUF': return M.houseFloor(false);
    case 'houseRoof': return M.houseRoof();
    case 'porch': return M.porch();
    case 'shedWall24': return M.shedWall(M.SHED.w);
    case 'shedWall12': return M.shedWall(M.SHED.d);
    case 'shedRoof': return M.shedRoof();
    case 'shedCols': return M.shedColumns();
    case 'millSeg0': return M.millSegment(0);
    case 'millSeg1': return M.millSegment(1);
    case 'millHead': return M.millHead();
    case 'millRotor': return M.millRotor();
    case 'trough': return M.trough();
    case 'lamp': return M.lampPost();
    case 'coop': return M.coop();
    case 'tractorG': return M.tractor(M.PAL.green);
    case 'tractorR': return M.tractor(M.PAL.red);
    case 'combine': return M.combine();
    case 'lodBarn': return M.lodBarn();
    case 'lodSilo': return M.lodSilo();
    case 'lodHouse': return M.lodHouse();
    default: return M.lodShed();
  }
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _c = new THREE.Color();
const _yAxis = new THREE.Vector3(0, 1, 0);

export class FarmRender {
  readonly root = new THREE.Group();
  batch: THREE.BatchedMesh | null = null;
  material: THREE.MeshStandardMaterial | null = null;
  readonly geo = {} as Record<GeoName, number>;
  /** Triangles per geometry (stats). */
  readonly tris = {} as Record<GeoName, number>;
  private live = new Set<number>();
  private maxInst = 768;
  private dummy = -1;
  private ready = false;
  /** Instance triangles currently drawn (stats). */
  triangles = 0;
  private triOf = new Map<number, number>();

  constructor(private ctx: GameContext) {}

  get ok(): boolean {
    return this.ready;
  }

  get count(): number {
    return this.live.size;
  }

  init(): void {
    this.root.name = 'farms';
    this.root.userData.perfOwner = 'farms';
    this.ctx.engine.scene.add(this.root);
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, metalness: 0.06 });
    mat.name = 'farms';
    patchChainMaterial(mat, 'farms-v1');
    this.material = mat;
    const geos: THREE.BufferGeometry[] = [];
    let verts = 0;
    for (const n of GEO_NAMES) {
      const g = makeGeo(n);
      geos.push(g);
      verts += g.getAttribute('position').count;
    }
    const b = new THREE.BatchedMesh(this.maxInst, verts + 64, 0, mat);
    b.name = 'farms';
    b.frustumCulled = false;
    // far squash pulls distant vertices inside the far plane: never cull per object against the real far plane
    b.perObjectFrustumCulled = false;
    b.sortObjects = false;
    b.castShadow = true;
    b.receiveShadow = true;
    b.userData.warmup = true;
    b.userData.perfOwner = 'farms';
    GEO_NAMES.forEach((n, k) => {
      this.geo[n] = b.addGeometry(geos[k]);
      this.tris[n] = geos[k].getAttribute('position').count / 3;
      geos[k].dispose();
    });
    // a hidden dummy far below: the batching (+ colour) program exists before the first farm
    this.dummy = b.addInstance(this.geo.trough);
    b.setMatrixAt(this.dummy, _m.makeTranslation(0, -900, 0));
    b.setColorAt(this.dummy, _c.setRGB(1, 1, 1));
    this.root.add(b);
    this.batch = b;
    this.ready = true;
  }

  /** A new instance of a geometry (−1 when the batch can't grow). */
  add(n: GeoName): number {
    const b = this.batch;
    if (!b) return -1;
    let id = -1;
    try {
      id = b.addInstance(this.geo[n]);
    } catch {
      try {
        this.maxInst *= 2;
        b.setInstanceCount(this.maxInst);
        id = b.addInstance(this.geo[n]);
      } catch (err) {
        reportError('[farms] batch instances failed', err);
        return -1;
      }
    }
    b.setColorAt(id, _c.setRGB(1, 1, 1));
    this.live.add(id);
    const t = this.tris[n];
    this.triOf.set(id, t);
    this.triangles += t;
    return id;
  }

  remove(id: number): void {
    const b = this.batch;
    if (!b || id < 0 || !this.live.has(id)) return;
    try {
      b.deleteInstance(id);
    } catch (err) {
      reportError('[farms] instance remove failed', err);
    }
    this.live.delete(id);
    this.triangles -= this.triOf.get(id) ?? 0;
    this.triOf.delete(id);
  }

  /** Pose from a LOCAL ground point + yaw (+ optional pre-built extra rotation). */
  pose(id: number, x: number, y: number, z: number, yaw: number): void {
    const b = this.batch;
    if (!b || id < 0) return;
    const rp = this.root.position;
    _q.setFromAxisAngle(_yAxis, yaw);
    _m.compose(_p.set(x - rp.x, y - rp.y, z - rp.z), _q, _s);
    b.setMatrixAt(id, _m);
  }

  /** Pose from a LOCAL world matrix (D03 segment frames). */
  matrix(id: number, m: THREE.Matrix4): void {
    const b = this.batch;
    if (!b || id < 0) return;
    _m.copy(m);
    const rp = this.root.position;
    _m.elements[12] -= rp.x;
    _m.elements[13] -= rp.y;
    _m.elements[14] -= rp.z;
    b.setMatrixAt(id, _m);
  }

  visible(id: number, on: boolean): void {
    const b = this.batch;
    if (!b || id < 0) return;
    try {
      if (b.getVisibleAt(id) !== on) b.setVisibleAt(id, on);
    } catch {
      /* deleted */
    }
  }

  color(id: number, r: number, g: number, bl: number): void {
    const b = this.batch;
    if (!b || id < 0) return;
    b.setColorAt(id, _c.setRGB(r, g, bl));
  }

  /** Floating origin: the root drifts with every shift; past 4 km fold its offset into the instances. */
  update(): void {
    const b = this.batch;
    if (!b) return;
    b.visible = this.live.size > 0;
    const rp = this.root.position;
    if (Math.abs(rp.x) < 4000 && Math.abs(rp.z) < 4000) return;
    for (const id of this.live) this.rebase(b, id, rp);
    rp.set(0, 0, 0);
  }

  private rebase(b: THREE.BatchedMesh, id: number, rp: THREE.Vector3): void {
    try {
      b.getMatrixAt(id, _m);
      _m.elements[12] += rp.x;
      _m.elements[13] += rp.y;
      _m.elements[14] += rp.z;
      b.setMatrixAt(id, _m);
    } catch {
      /* deleted */
    }
  }

  dispose(): void {
    const b = this.batch;
    if (b) {
      b.removeFromParent();
      b.dispose();
    }
    this.material?.dispose();
    this.root.removeFromParent();
    this.batch = null;
    this.live.clear();
    this.ready = false;
  }
}
