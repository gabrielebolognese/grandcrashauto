import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';
import { patchChainMaterial } from '../chain/farMaterial';
import { baseLayout, HANGAR, type BaseLayout } from './gen';
import { farSilhouetteGeo, type FarPart } from './models';

/**
 * S09-b · far LOD of the military bases: every KNOWN base (airport lattice cells already placed) between its loaded
 * kit and `radius` (12–20 km by quality) gets ONE instance of a merged silhouette (3 hangar barrel roofs + walls,
 * 2 radar masts + dishes, 6 watchtowers, 2 bunkers, 4 turret blocks; ~1.5k triangles) in the site frame: one
 * InstancedMesh for all far bases = 1 draw. W04 far squash + haze (chain's patch), never frustum culled (the squash moves
 * vertices inside the far plane). A loaded base whose kit is built hides its silhouette. Instances are rewritten from
 * ABSOLUTE poses every 1.5 s (core's origin shift moves the mesh in between).
 */

const CAP = 32;
const ROOF = 0x8d978b, CONCRETE = 0xb3ad9f, WHITE = 0xe9e6dc, RED = 0xc8473b, STEEL = 0x7e858a, OLIVE = 0x5f6a45, BERM = 0x8d9a5e;
const _m = new THREE.Matrix4();

function silhouetteParts(): FarPart[] {
  // the layout in its own site frame: th = 0 → pose (ax, az) = (x', z'), yaw = the site-frame yaw
  const L = baseLayout({ id: 'far', name: 'Far', ax: 0, az: 0, yaw: Math.PI / 2, elevation: 0, seed: 0 });
  const { w: W, d: D, wallH, rise } = HANGAR;
  const P: FarPart[] = [];
  const box = (x: number, y: number, z: number, sx: number, sy: number, sz: number, yaw: number, color: number) => P.push({ kind: 'box', x, y, z, sx, sy, sz, yaw, color });
  for (const h of L.hangars) {
    // hangar yaw is 0 in the site frame: local offsets add directly
    P.push({ kind: 'arch', x: h.ax, y: wallH, z: h.az, sx: W / 2, sy: rise, sz: D, yaw: h.yaw, color: ROOF });
    box(h.ax - W / 2 + 0.5, wallH / 2, h.az, 1, wallH, D, h.yaw, CONCRETE);
    box(h.ax + W / 2 - 0.5, wallH / 2, h.az, 1, wallH, D, h.yaw, CONCRETE);
    box(h.ax, wallH / 2, h.az + D / 2 - 0.5, W, wallH, 1, h.yaw, CONCRETE);
  }
  for (const r of L.radars) {
    box(r.ax, 4, r.az, 2.4, 8, 2.4, r.yaw, WHITE);
    box(r.ax, 11, r.az, 1.8, 6, 1.8, r.yaw, RED);
    box(r.ax, 18.5, r.az, 9, 8, 1.2, r.yaw, WHITE);
  }
  for (const t of L.towers) {
    box(t.ax, 5, t.az, 3.6, 10, 3.6, t.yaw, STEEL);
    box(t.ax, 11.6, t.az, 5.4, 3.2, 5.4, t.yaw, OLIVE);
  }
  for (const b of L.bunkers) box(b.ax, 3.6, b.az, 30, 7.2, 13, b.yaw, BERM);
  for (const t of L.turrets) box(t.ax, 2, t.az, 5, 4, 5, t.yaw, OLIVE);
  return P;
}

export class BaseFar {
  private mesh: THREE.InstancedMesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  private mat: THREE.MeshStandardMaterial | null = null;
  private t = 0;
  readonly stats = { shown: 0, radius: 0 };

  constructor(private ctx: GameContext) {}

  init(): void {
    const geo = farSilhouetteGeo(silhouetteParts());
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.9, metalness: 0 });
    patchChainMaterial(mat, 'bases-far-v1');
    const mesh = new THREE.InstancedMesh(geo, mat, CAP);
    mesh.name = 'bases-far';
    mesh.userData.owner = 'bases';
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.ctx.engine.scene.add(mesh);
    this.mesh = mesh;
    this.geo = geo;
    this.mat = mat;
    warmMaterials(this.ctx, [{ material: mat, instanced: true, geometry: geo }]);
  }

  /** `hidden(id)` = that base draws its own kit. fx / fz = the focus (ABSOLUTE). */
  update(dt: number, known: ReadonlyMap<string, BaseLayout>, hidden: (id: string) => boolean, fx: number, fz: number, force = false): void {
    const mesh = this.mesh;
    if (!mesh) return;
    this.t -= dt;
    if (this.t > 0 && !force) return;
    this.t = 1.5;
    const lv = this.ctx.quality.level;
    const R = lv === 'low' ? 14000 : lv === 'high' ? 20000 : 17000;
    this.stats.radius = R;
    const o = this.ctx.origin.offset;
    mesh.position.set(0, 0, 0);
    let n = 0;
    for (const L of known.values()) {
      if (n >= CAP) break;
      const dx = L.ax - fx, dz = L.az - fz;
      if (dx * dx + dz * dz > R * R || hidden(L.id)) continue;
      _m.makeRotationY(L.th);
      _m.elements[12] = L.ax - o.x;
      _m.elements[13] = L.E;
      _m.elements[14] = L.az - o.z;
      mesh.setMatrixAt(n++, _m);
    }
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.updateMatrixWorld();
    this.stats.shown = n;
  }

  dispose(): void {
    this.mesh?.removeFromParent();
    this.geo?.dispose();
    this.mat?.dispose();
    this.mesh = null;
    this.geo = null;
    this.mat = null;
  }
}
