import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

/**
 * T8-N06 · air-raid siren poles: ONE InstancedMesh (pole + motor housing + a ring of horns, vertex colours). They
 * rise out of the ground over 2 s when the alert starts and sink back after the all clear. Root space.
 */
export class Sirens {
  readonly mesh: THREE.InstancedMesh;
  private geo: THREE.BufferGeometry;
  private mat: THREE.MeshStandardMaterial;
  readonly pos: Float32Array;
  n = 0;
  private born = 0;
  private sinkAt = -1;
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private v = new THREE.Vector3();
  private s = new THREE.Vector3();
  private yAxis = new THREE.Vector3(0, 1, 0);

  constructor(parent: THREE.Object3D, readonly cap = 16) {
    const parts: THREE.BufferGeometry[] = [];
    const tint = (g: THREE.BufferGeometry, hex: number) => {
      const c = new THREE.Color(hex);
      const n = g.getAttribute('position').count;
      const a = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) a.set([c.r, c.g, c.b], i * 3);
      g.setAttribute('color', new THREE.Float32BufferAttribute(a, 3));
      g.deleteAttribute('uv');
      return g;
    };
    parts.push(tint(new THREE.CylinderGeometry(0.16, 0.24, 14, 8).translate(0, 7, 0), 0x6f747c));
    parts.push(tint(new THREE.CylinderGeometry(0.6, 0.6, 1.0, 10).translate(0, 14.4, 0), 0xd8d2c4));
    parts.push(tint(new THREE.CylinderGeometry(0.35, 0.6, 0.35, 10).translate(0, 15.05, 0), 0xb8302a));
    for (let k = 0; k < 4; k++) {
      const h = new THREE.CylinderGeometry(0.42, 0.14, 1.1, 8, 1, true).rotateZ(Math.PI / 2).translate(0.95, 14.4, 0).rotateY((k * Math.PI) / 2);
      parts.push(tint(h, 0x9aa1a9));
    }
    parts.push(tint(new THREE.BoxGeometry(0.5, 0.7, 0.3).translate(0, 3, 0.25), 0xffe39a)); // the control box
    this.geo = mergeGeometries(parts.map((g) => g.toNonIndexed()), false)!;
    for (const p of parts) p.dispose();
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.35 });
    this.mat.name = 'exodus-siren';
    this.mesh = new THREE.InstancedMesh(this.geo, this.mat, cap);
    this.mesh.count = 0;
    this.mesh.castShadow = true;
    this.mesh.frustumCulled = false;
    this.mesh.name = 'exodus.sirens';
    this.mesh.userData.owner = 'exodus';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    parent.add(this.mesh);
    this.pos = new Float32Array(cap * 3);
  }

  /** Root-space positions (x y z triples, y = ground). */
  set(points: number[], now: number): void {
    this.n = Math.min(this.cap, Math.floor(points.length / 3));
    for (let i = 0; i < this.n * 3; i++) this.pos[i] = points[i];
    this.born = now;
    this.sinkAt = -1;
  }

  sink(now: number): void {
    if (this.n > 0 && this.sinkAt < 0) this.sinkAt = now;
  }

  update(now: number): void {
    if (this.n === 0) {
      this.mesh.count = 0;
      this.mesh.visible = false;
      return;
    }
    let k = Math.min(1, (now - this.born) / 2.2);
    if (this.sinkAt >= 0) k = Math.min(k, 1 - (now - this.sinkAt - 8) / 3);
    if (k <= 0 && this.sinkAt >= 0) {
      this.n = 0;
      this.mesh.count = 0;
      this.mesh.visible = false;
      return;
    }
    const e = k * k * (3 - 2 * k);
    for (let i = 0; i < this.n; i++) {
      // staggered rise, a slow turn of the whole head (the horns sweep the city)
      const ki = Math.max(0, Math.min(1, e * 1.4 - (i % 4) * 0.1));
      this.q.setFromAxisAngle(this.yAxis, now * 0.9 + i);
      this.v.set(this.pos[i * 3], this.pos[i * 3 + 1] - 15.5 * (1 - ki), this.pos[i * 3 + 2]);
      this.m.compose(this.v, this.q, this.s.set(1, 1, 1));
      this.mesh.setMatrixAt(i, this.m);
    }
    this.mesh.count = this.n;
    this.mesh.visible = true;
    this.mesh.instanceMatrix.needsUpdate = true;
  }

  clear(): void {
    this.n = 0;
    this.sinkAt = -1;
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
  }
}
