import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { missileModel } from '../../missiles/Launchers';
import { LAUNCHER_TYPES } from '../../missiles/types';

/**
 * Projectile meshes: ONE InstancedMesh per model (rocket, missile, grenade, bomb, charge), written from the pool's
 * data every frame (LOCAL coords, `noOriginShift`). Rocket and missile reuse the air-defence missile geometry
 * (src/missiles/Launchers.ts `missileModel`) at a smaller scale; the others are tiny merged vertex-coloured meshes.
 */

export const MODEL_IDS = ['rocket', 'missile', 'grenade', 'bomb', 'charge'] as const;
export type ModelId = (typeof MODEL_IDS)[number];

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _qr = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const Z = new THREE.Vector3(0, 0, 1);

function colored(geo: THREE.BufferGeometry, col: number, m: THREE.Matrix4): THREE.BufferGeometry {
  const p = geo.index ? geo.toNonIndexed() : geo;
  if (p !== geo) geo.dispose();
  p.applyMatrix4(m);
  p.deleteAttribute('uv');
  const c = new THREE.Color(col);
  const arr = new Float32Array(p.attributes.position.count * 3);
  for (let i = 0; i < arr.length; i += 3) c.toArray(arr, i);
  p.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return p;
}

function merge(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  const g = mergeGeometries(parts)!;
  for (const p of parts) p.dispose();
  return g;
}

const at = (x: number, y: number, z: number, rz = 0) => new THREE.Matrix4().makeRotationZ(rz).setPosition(x, y, z);

function grenadeGeo(): THREE.BufferGeometry {
  return merge([
    colored(new THREE.SphereGeometry(0.11, 10, 8).scale(1, 1, 1.25), 0x3f5a35, at(0, 0, 0)),
    colored(new THREE.CylinderGeometry(0.113, 0.113, 0.04, 10).rotateX(Math.PI / 2), 0xd9b23a, at(0, 0, 0.02)),
    colored(new THREE.CylinderGeometry(0.05, 0.06, 0.06, 8).rotateX(Math.PI / 2), 0x7a7a72, at(0, 0, 0.15)),
  ]);
}

function bombGeo(): THREE.BufferGeometry {
  const parts = [
    colored(new THREE.CylinderGeometry(0.2, 0.2, 1.1, 12).rotateX(Math.PI / 2), 0x55603f, at(0, 0, 0)),
    colored(new THREE.SphereGeometry(0.2, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2).rotateX(Math.PI / 2), 0x55603f, at(0, 0, 0.55)),
    colored(new THREE.ConeGeometry(0.2, 0.45, 12).rotateX(-Math.PI / 2), 0x4a5237, at(0, 0, -0.77)),
    colored(new THREE.CylinderGeometry(0.205, 0.205, 0.06, 12).rotateX(Math.PI / 2), 0xe6c13a, at(0, 0, 0.32)),
  ];
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) / 2;
    parts.push(colored(new THREE.BoxGeometry(0.02, 0.34, 0.3), 0x4a5237, at(Math.cos(a) * 0.2, Math.sin(a) * 0.2, -0.86, a - Math.PI / 2)));
  }
  return merge(parts);
}

function chargeGeo(): THREE.BufferGeometry {
  return merge([
    colored(new THREE.BoxGeometry(0.32, 0.12, 0.22), 0xc0392f, at(0, 0, 0)),
    colored(new THREE.BoxGeometry(0.2, 0.05, 0.14), 0x2a2a2e, at(0, 0.08, 0)),
    colored(new THREE.CylinderGeometry(0.025, 0.025, 0.1, 6), 0xdddddd, at(0.11, 0.1, 0.06)),
  ]);
}

interface ModelMesh {
  mesh: THREE.InstancedMesh;
  n: number;
  /** Per-instance scale of the shared geometry. */
  scale: number;
  ownGeo: boolean;
}

export class Models {
  private meshes = new Map<string, ModelMesh>();
  private mat: THREE.MeshStandardMaterial;

  constructor(private scene: THREE.Scene, private cap: number) {
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.25, emissive: 0x1a1a1a });
    const rocketSrc = missileModel(LAUNCHER_TYPES.octo).children[0] as THREE.Mesh; // 2.8 m long, white + yellow tip
    const missileSrc = missileModel(LAUNCHER_TYPES.quad).children[0] as THREE.Mesh; // 4.6 m, white + blue tip
    const add = (id: ModelId, geo: THREE.BufferGeometry, scale: number, own: boolean, mat: THREE.Material) => this.addModel(id, geo, mat, scale, own);
    add('rocket', rocketSrc.geometry, 0.55, false, rocketSrc.material as THREE.Material);
    add('missile', missileSrc.geometry, 0.5, false, missileSrc.material as THREE.Material);
    add('grenade', grenadeGeo(), 1.3, true, this.mat);
    add('bomb', bombGeo(), 1, true, this.mat);
    add('charge', chargeGeo(), 1.2, true, this.mat);
  }

  /**
   * One more projectile model (X02 car missile, bunker buster…): ONE InstancedMesh of `geo` × `scale`, nose +Z, LOCAL
   * coords. `own` = dispose the geometry with the pool (shared / cached ones: false). A known id is kept as it is.
   */
  addModel(id: string, geo: THREE.BufferGeometry, mat: THREE.Material, scale = 1, own = false, cap = this.cap): void {
    if (this.meshes.has(id)) return;
    const mesh = new THREE.InstancedMesh(geo, mat, cap);
    mesh.name = `weapons-${id}`;
    mesh.count = 0;
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.userData.noOriginShift = true;
    mesh.userData.warmup = true;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.visible = false;
    this.scene.add(mesh);
    this.meshes.set(id, { mesh, n: 0, scale, ownGeo: own });
  }

  has(id: string): boolean {
    return this.meshes.has(id);
  }

  begin(): void {
    for (const m of this.meshes.values()) m.n = 0;
  }

  /** One instance of model `id` at (x, y, z), nose along (dx, dy, dz) (unit), rolled by `roll`, size × `k`. */
  put(id: string, x: number, y: number, z: number, dx: number, dy: number, dz: number, roll = 0, k = 1): void {
    const m = this.meshes.get(id);
    if (!m || m.n >= m.mesh.instanceMatrix.count) return;
    _d.set(dx, dy, dz);
    if (_d.lengthSq() < 1e-8) _d.set(0, 0, 1);
    _q.setFromUnitVectors(Z, _d.normalize());
    if (roll) _q.multiply(_qr.setFromAxisAngle(Z, roll));
    _p.set(x, y, z);
    const s = m.scale * k;
    _s.set(s, s, s);
    _m.compose(_p, _q, _s);
    m.mesh.setMatrixAt(m.n++, _m);
  }

  end(): void {
    for (const m of this.meshes.values()) {
      m.mesh.count = m.n;
      m.mesh.visible = m.n > 0;
      if (m.n) {
        m.mesh.instanceMatrix.clearUpdateRanges();
        m.mesh.instanceMatrix.addUpdateRange(0, m.n * 16);
        m.mesh.instanceMatrix.needsUpdate = true;
      }
    }
  }

  dispose(): void {
    for (const m of this.meshes.values()) {
      m.mesh.removeFromParent();
      if (m.ownGeo) m.mesh.geometry.dispose();
      m.mesh.dispose();
    }
    this.meshes.clear();
    this.mat.dispose();
  }
}
