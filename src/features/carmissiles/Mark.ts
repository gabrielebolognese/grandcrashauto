import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

const UP = new THREE.Vector3(0, 1, 0);

function tinted(g: THREE.BufferGeometry, top: number, bottom: number, axisY: boolean): THREE.BufferGeometry {
  const p = g.index ? g.toNonIndexed() : g;
  if (p !== g) g.dispose();
  p.deleteAttribute('uv');
  const pos = p.attributes.position;
  const arr = new Float32Array(pos.count * 3);
  const c = new THREE.Color(0xff3b30);
  let lo = Infinity, hi = -Infinity;
  if (axisY) for (let i = 0; i < pos.count; i++) {
    lo = Math.min(lo, pos.getY(i));
    hi = Math.max(hi, pos.getY(i));
  }
  for (let i = 0; i < pos.count; i++) {
    const k = axisY ? bottom + (top - bottom) * ((pos.getY(i) - lo) / Math.max(1e-6, hi - lo)) : top;
    arr[i * 3] = c.r * k;
    arr[i * 3 + 1] = c.g * k;
    arr[i * 3 + 2] = c.b * k;
  }
  p.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return p;
}

/**
 * X02 bunker-buster mark: a red target disc (ring + cross + centre dot) lying on the ground / roof, and a thin light
 * pillar fading up 70 m so you find it from the car. ONE additive mesh (1 draw call), shown only while there is a
 * mark; LOCAL point kept by the owner (shifted on originShift), the mesh is `noOriginShift` and placed every frame.
 */
export class Mark {
  readonly mesh: THREE.Mesh;
  readonly mat: THREE.MeshBasicMaterial;
  readonly point = new THREE.Vector3();
  readonly normal = new THREE.Vector3(0, 1, 0);
  active = false;
  /** 0 = live designator (ALT held), 1 = placed (ALT released), 2 = a buster is on its way. */
  state = 0;
  private t = 0;

  constructor(scene: THREE.Scene) {
    const ring = new THREE.RingGeometry(4.2, 5, 48).rotateX(-Math.PI / 2);
    const inner = new THREE.RingGeometry(1.6, 2.1, 32).rotateX(-Math.PI / 2);
    const dot = new THREE.CircleGeometry(0.55, 16).rotateX(-Math.PI / 2);
    const bars: THREE.BufferGeometry[] = [];
    for (let k = 0; k < 4; k++) {
      const b = new THREE.PlaneGeometry(0.35, 2.2).rotateX(-Math.PI / 2).translate(0, 0, 3.3).rotateY((k * Math.PI) / 2);
      bars.push(tinted(b, 1.2, 1.2, false));
    }
    const pillar = new THREE.CylinderGeometry(0.35, 0.6, 70, 10, 1, true).translate(0, 35, 0);
    const g = mergeGeometries([tinted(ring, 1.6, 1.6, false), tinted(inner, 1.4, 1.4, false), tinted(dot, 2, 2, false), ...bars, tinted(pillar, 0, 0.9, true)])!;
    this.mat = new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      fog: false, toneMapped: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.name = 'carmissiles-mark';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 5;
    this.mesh.visible = false;
    this.mesh.userData.noOriginShift = true;
    this.mesh.userData.warmup = true;
    this.mesh.userData.perfOwner = 'carmissiles';
    scene.add(this.mesh);
  }

  set(p: THREE.Vector3, n: THREE.Vector3 | null, state: number): void {
    this.point.copy(p);
    this.normal.copy(n && n.lengthSq() > 0.1 ? n : UP).normalize();
    // a wall hit lies flat anyway (the owner moves wall marks onto the roof; this is the fallback)
    if (this.normal.y < 0.5) this.normal.copy(UP);
    if (!this.active) this.t = 0;
    this.active = true;
    this.state = state;
  }

  clear(): void {
    this.active = false;
    this.mesh.visible = false;
  }

  shift(dx: number, dz: number): void {
    this.point.x -= dx;
    this.point.z -= dz;
  }

  /** Per frame (real dt): place, pulse, scale with the camera distance so it reads from far away. */
  update(realDt: number, cam: THREE.Camera): void {
    if (!this.active) {
      this.mesh.visible = false;
      return;
    }
    this.t += realDt;
    const m = this.mesh;
    m.visible = true;
    m.position.copy(this.point).addScaledVector(this.normal, 0.15);
    m.quaternion.setFromUnitVectors(UP, this.normal);
    const d = cam.position.distanceTo(this.point);
    const s = THREE.MathUtils.clamp(d / 90, 0.6, 6);
    const pulse = this.state === 0 ? 1 + 0.12 * Math.sin(this.t * 14) : this.state === 2 ? 1 + 0.25 * Math.sin(this.t * 22) : 1 + 0.06 * Math.sin(this.t * 6);
    m.scale.set(s * pulse, s, s * pulse);
    m.rotateY(this.t * (this.state === 2 ? 2.4 : 0.6));
    this.mat.opacity = this.state === 0 ? 0.7 : 0.95;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mat.dispose();
  }
}
