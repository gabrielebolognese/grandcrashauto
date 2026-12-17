import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { libMaterial, sharedStandard } from '../../core/materials';
import { warmMaterials } from '../../core/warm';
import { hookGeo } from './geo';

const UP = new THREE.Vector3(0, 1, 0);
const DOWN = new THREE.Vector3(0, -1, 0);
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _rotY = new THREE.Quaternion().setFromAxisAngle(UP, Math.PI / 2);

/**
 * Y06 · the small moving bits of every crane, ONE InstancedMesh per kind for all cranes: balls, hook blocks, cables
 * (unit cylinders stretched between two points), chain links. Matrices are LOCAL world poses rewritten every frame
 * (noOriginShift). 4 draw calls in total.
 */
export class CraneDraw {
  readonly balls: THREE.InstancedMesh;
  readonly hooks: THREE.InstancedMesh;
  readonly cables: THREE.InstancedMesh;
  readonly links: THREE.InstancedMesh;
  private readonly all: THREE.InstancedMesh[];

  constructor(private ctx: GameContext) {
    const steel = sharedStandard({ color: 0x3a3d42, roughness: 0.38, metalness: 0.8 });
    const wire = sharedStandard({ color: 0x24262b, roughness: 0.6, metalness: 0.5 });
    const vc = libMaterial('vc.flat', ctx);
    this.balls = this.mk('cranes.balls', new THREE.IcosahedronGeometry(1, 2), steel, 12, true);
    this.hooks = this.mk('cranes.hooks', hookGeo(), vc, 12, true);
    const cg = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true);
    cg.translate(0, 0.5, 0);
    this.cables = this.mk('cranes.cables', cg, wire, 48, false);
    this.links = this.mk('cranes.links', new THREE.TorusGeometry(0.3, 0.07, 5, 10).scale(0.75, 1.5, 1), steel, 96, true);
    this.all = [this.balls, this.hooks, this.cables, this.links];
  }

  private mk(name: string, g: THREE.BufferGeometry, mat: THREE.Material, cap: number, shadow: boolean): THREE.InstancedMesh {
    const m = new THREE.InstancedMesh(g, mat, cap);
    m.name = name;
    m.userData.owner = 'cranes';
    m.userData.noOriginShift = true;
    m.frustumCulled = true; // T1 hook (HEALTH-923-b): culled (was always drawn + always in the shadow map); sphere refreshed in end()
    m.castShadow = shadow;
    m.count = 0;
    return m;
  }

  init(): void {
    for (const m of this.all) this.ctx.engine.scene.add(m);
    warmMaterials(this.ctx, this.all.map((m) => ({ material: m.material as THREE.Material, instanced: true as const, shadow: m.castShadow })));
  }

  begin(): void {
    for (const m of this.all) m.count = 0;
  }

  end(): void {
    for (const m of this.all) if (m.count > 0) {
      m.instanceMatrix.needsUpdate = true;
      m.computeBoundingSphere(); // T1 hook (HEALTH-923-b): no alloc once the sphere exists
    }
  }

  ball(p: THREE.Vector3, q: THREE.Quaternion, r: number): void {
    const m = this.balls;
    if (m.count >= m.instanceMatrix.count) return;
    _m.compose(p, q, _s.setScalar(r));
    m.setMatrixAt(m.count++, _m);
  }

  /** Hook block hanging from p along dir (unit, pointing down the line). */
  hook(p: THREE.Vector3, dir: THREE.Vector3): void {
    const m = this.hooks;
    if (m.count >= m.instanceMatrix.count) return;
    _q.setFromUnitVectors(DOWN, dir);
    _m.compose(p, _q, _s.setScalar(1));
    m.setMatrixAt(m.count++, _m);
  }

  cable(a: THREE.Vector3, b: THREE.Vector3, r: number): void {
    const m = this.cables;
    if (m.count >= m.instanceMatrix.count) return;
    _d.subVectors(b, a);
    const len = _d.length();
    if (len < 1e-3) return;
    _q.setFromUnitVectors(UP, _d.multiplyScalar(1 / len));
    _m.compose(a, _q, _s.set(r, len, r));
    m.setMatrixAt(m.count++, _m);
  }

  /** n chain links from a to b (alternating 90°). */
  chain(a: THREE.Vector3, b: THREE.Vector3, n: number, scale = 1): void {
    const m = this.links;
    _d.subVectors(b, a);
    const len = _d.length();
    if (len < 1e-3) return;
    _d.multiplyScalar(1 / len);
    _q.setFromUnitVectors(UP, _d);
    for (let i = 0; i < n && m.count < m.instanceMatrix.count; i++) {
      _p.copy(a).addScaledVector(_d, ((i + 0.5) / n) * len);
      _m.compose(_p, _q, _s.setScalar(scale));
      if (i & 1) _m.multiply(_mr.makeRotationFromQuaternion(_rotY));
      m.setMatrixAt(m.count++, _m);
    }
  }

  dispose(): void {
    for (const m of this.all) {
      m.removeFromParent();
      m.geometry.dispose();
      m.dispose();
    }
  }
}

const _mr = new THREE.Matrix4();
