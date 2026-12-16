import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _d = new THREE.Vector3();
const _p = new THREE.Vector3();
const _c = new THREE.Color();
const FWD = new THREE.Vector3(0, 0, 1);

/**
 * C07 · speed lines: N motes of air standing still in the world (LOCAL), drawn as thin streaks along your velocity
 * (length ∝ speed): flying through them reads as rushing air. ONE instanced draw call, additive, faded by instance
 * colour; respawned ahead of the camera when they pass behind. Shown at dive / wingsuit speeds and close to terrain.
 */
export class Streaks {
  readonly mesh: THREE.InstancedMesh;
  private readonly pos: Float32Array;
  private readonly geo: THREE.BufferGeometry;
  private readonly mat: THREE.MeshBasicMaterial;
  private seeded = false;
  private shown = false;

  constructor(ctx: GameContext, private n: number) {
    // two crossed unit quads along +Z (visible from any side)
    const g = new THREE.BufferGeometry();
    const v = [
      -0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5, // flat (XZ)
      0, -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, // upright (YZ)
    ];
    g.setAttribute('position', new THREE.Float32BufferAttribute(v, 3));
    g.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
    g.computeBoundingSphere();
    this.geo = g;
    this.mat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, fog: false });
    this.mat.name = 'skydive.streaks';
    const mesh = new THREE.InstancedMesh(g, this.mat, n);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < n; i++) mesh.setColorAt(i, _c.setRGB(0, 0, 0));
    mesh.frustumCulled = false;
    mesh.userData.noOriginShift = true;
    mesh.userData.owner = 'skydive';
    mesh.name = 'skydive-streaks';
    mesh.renderOrder = 5;
    mesh.visible = false;
    this.mesh = mesh;
    this.pos = new Float32Array(n * 3);
    ctx.engine.scene.add(mesh);
    warmMaterials(ctx, [{ material: this.mat, instanced: 'color', geometry: g }]);
  }

  private respawn(i: number, cam: THREE.Vector3, dir: THREE.Vector3, near: boolean): void {
    // a random point in a ring around the flight line, ahead
    const ahead = near ? 4 + Math.random() * 36 : 18 + Math.random() * 24;
    // a perpendicular: dir × +Z, or dir × +X when flying along Z
    if (dir.x * dir.x + dir.y * dir.y > 0.04) _p.set(dir.y, -dir.x, 0).normalize();
    else _p.set(0, dir.z, -dir.y).normalize();
    _d.crossVectors(dir, _p).normalize();
    const a = Math.random() * Math.PI * 2, r = 1.6 + Math.random() * 7;
    const o = i * 3;
    this.pos[o] = cam.x + dir.x * ahead + (_p.x * Math.cos(a) + _d.x * Math.sin(a)) * r;
    this.pos[o + 1] = cam.y + dir.y * ahead + (_p.y * Math.cos(a) + _d.y * Math.sin(a)) * r;
    this.pos[o + 2] = cam.z + dir.z * ahead + (_p.z * Math.cos(a) + _d.z * Math.sin(a)) * r;
  }

  /** k 0..1 intensity, vel = your velocity (LOCAL m/s), cam = camera position. */
  update(k: number, vel: THREE.Vector3, cam: THREE.Vector3): void {
    const sp = vel.length();
    if (k < 0.02 || sp < 5) {
      if (this.shown) {
        this.mesh.visible = false;
        this.shown = false;
        this.seeded = false;
      }
      return;
    }
    const dir = _s.copy(vel).multiplyScalar(1 / sp);
    if (!this.seeded) {
      for (let i = 0; i < this.n; i++) this.respawn(i, cam, dir, true);
      this.seeded = true;
    }
    _q.setFromUnitVectors(FWD, dir);
    const len = Math.min(9, 0.9 + sp * 0.05);
    const w = 0.022;
    for (let i = 0; i < this.n; i++) {
      const o = i * 3;
      const dx = this.pos[o] - cam.x, dy = this.pos[o + 1] - cam.y, dz = this.pos[o + 2] - cam.z;
      const along = dx * dir.x + dy * dir.y + dz * dir.z;
      if (along < -3 || along > 60) this.respawn(i, cam, dir, false);
      _p.fromArray(this.pos, o);
      _m.compose(_p, _q, _d.set(w, w, len));
      this.mesh.setMatrixAt(i, _m);
      const fade = Math.min(1, Math.max(0, (along + 3) / 6)) * Math.min(1, Math.max(0, (50 - along) / 20));
      const b = k * fade;
      this.mesh.setColorAt(i, _c.setRGB(b, b, b * 1.05));
    }
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
    this.mesh.visible = true;
    this.shown = true;
  }

  /** Floating origin: the motes are LOCAL. */
  shift(delta: THREE.Vector3): void {
    for (let i = 0; i < this.n; i++) {
      this.pos[i * 3] -= delta.x;
      this.pos[i * 3 + 2] -= delta.z;
    }
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.geo.dispose();
    this.mat.dispose();
    this.mesh.dispose();
  }
}
