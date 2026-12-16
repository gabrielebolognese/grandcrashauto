import * as THREE from 'three';
import type { ChargeModel } from './models';
import { XCFG } from './config';

const UP = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion();
const _n = new THREE.Vector3();
export const ARC_N = 48;

/**
 * X04 placement ghost + throw arc: a pulsing translucent copy of the charge where FIRE would put it (C4 / timed /
 * mine within reach under the crosshair, under / behind the car), and while a throw is held, the dotted arc it would
 * fly with the ghost where it lands. One Mesh (geometry swapped per kind) + one Points (48 dots): ≤ 2 draw calls,
 * only while shown. LOCAL coords, rewritten every frame (noOriginShift).
 */
export class Ghost {
  readonly mat = new THREE.MeshBasicMaterial({ color: 0x9ef0ff, transparent: true, opacity: 0.5, depthWrite: false, toneMapped: false });
  readonly arcMat = new THREE.PointsMaterial({ color: 0xc8f8ff, size: 5, sizeAttenuation: false, transparent: true, opacity: 0.9, depthWrite: false, toneMapped: false });
  mesh: THREE.Mesh | null = null;
  arc: THREE.Points | null = null;
  /** Write the arc points here (x, y, z triples), then showArc(n). */
  readonly arcPos = new Float32Array(ARC_N * 3);
  private geos: readonly ChargeModel[] = [];

  init(scene: THREE.Scene, geos: readonly ChargeModel[]): void {
    this.geos = geos;
    this.mat.name = 'explosives-ghost';
    this.arcMat.name = 'explosives-arc';
    const m = new THREE.Mesh(geos[1]?.geo ?? new THREE.BoxGeometry(0.3, 0.1, 0.2), this.mat);
    m.name = 'explosives-ghost';
    m.visible = false;
    m.frustumCulled = false;
    m.renderOrder = 3;
    m.userData.noOriginShift = true;
    m.userData.owner = 'explosives';
    scene.add(m);
    this.mesh = m;
    const g = new THREE.BufferGeometry();
    const attr = new THREE.BufferAttribute(this.arcPos, 3);
    attr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', attr);
    g.setDrawRange(0, 0);
    const pts = new THREE.Points(g, this.arcMat);
    pts.name = 'explosives-arc';
    pts.visible = false;
    pts.frustumCulled = false;
    pts.renderOrder = 3;
    pts.userData.noOriginShift = true;
    pts.userData.owner = 'explosives';
    scene.add(pts);
    this.arc = pts;
  }

  /** The ghost of charge `kind` at p on a surface with normal n (pulsing). */
  show(kind: number, p: THREE.Vector3, n: THREE.Vector3, now: number, landing = false): void {
    const m = this.mesh;
    if (!m) return;
    const geo = this.geos[kind]?.geo;
    if (geo && m.geometry !== geo) m.geometry = geo;
    _n.copy(n);
    if (_n.lengthSq() < 1e-6) _n.copy(UP);
    else _n.normalize();
    _q.setFromUnitVectors(UP, _n);
    m.quaternion.copy(_q);
    m.position.copy(p).addScaledVector(_n, 0.01);
    m.scale.setScalar(XCFG.modelScale * (landing ? 1.15 : 1));
    this.mat.opacity = 0.32 + 0.22 * (0.5 + 0.5 * Math.sin(now * 7));
    this.mat.color.setHex(landing ? 0xffd08a : 0x9ef0ff);
    m.visible = true;
  }

  hide(): void {
    if (this.mesh) this.mesh.visible = false;
  }

  /** The dotted throw arc: the first `n` points of arcPos. */
  showArc(n: number): void {
    const a = this.arc;
    if (!a) return;
    const k = Math.min(n, ARC_N);
    const attr = a.geometry.getAttribute('position') as THREE.BufferAttribute;
    attr.clearUpdateRanges();
    attr.needsUpdate = true;
    a.geometry.setDrawRange(0, k);
    a.visible = k > 1;
  }

  hideArc(): void {
    if (this.arc) this.arc.visible = false;
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh = null;
    }
    if (this.arc) {
      this.arc.removeFromParent();
      this.arc.geometry.dispose();
      this.arc = null;
    }
    this.mat.dispose();
    this.arcMat.dispose();
  }
}
