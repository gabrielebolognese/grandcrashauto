import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

const N = 8;
const LIFE = 0.5; // real s

/**
 * T2-N05 · The "inhale": destruction undone while rewinding sucks back in: a gold fresnel shell collapses from the
 * damage radius into the spot (and a thin ring on the ground). One instanced draw (pool of 8), shares the echo's
 * shader (its own material instance: the same program). Positions LOCAL, shifted with the origin.
 */
export class Inhale {
  private mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.ShaderMaterial | null = null;
  private readonly t = new Float32Array(N).fill(-1);
  private readonly r = new Float32Array(N);
  private readonly p = new Float64Array(N * 3);
  private next = 0;

  constructor(private readonly ctx: GameContext) {}

  init(base: THREE.ShaderMaterial | null): void {
    if (!base) return;
    const mat = base.clone();
    mat.uniforms.uA.value = 0.7;
    this.mat = mat;
    const m = new THREE.InstancedMesh(new THREE.SphereGeometry(1, 18, 12), mat, N);
    m.name = 'rewind-inhale';
    m.count = 0;
    m.frustumCulled = false;
    m.visible = false;
    m.renderOrder = 21;
    m.userData.owner = 'rewind';
    m.userData.noOriginShift = true;
    m.userData.replayIgnore = true;
    this.mesh = m;
    this.ctx.engine.scene.add(m);
  }

  add(pos: THREE.Vector3, radius: number): void {
    const i = this.next;
    this.next = (i + 1) % N;
    this.t[i] = 0;
    this.r[i] = Math.min(60, Math.max(2, radius));
    this.p[i * 3] = pos.x;
    this.p[i * 3 + 1] = pos.y;
    this.p[i * 3 + 2] = pos.z;
  }

  update(rdt: number): void {
    const m = this.mesh;
    if (!m || !this.mat) return;
    let k = 0;
    for (let i = 0; i < N; i++) {
      if (this.t[i] < 0) continue;
      this.t[i] += rdt;
      const u = this.t[i] / LIFE;
      if (u >= 1) {
        this.t[i] = -1;
        continue;
      }
      const s = this.r[i] * (1 - u) * (1 - u) + 0.05;
      _p.set(this.p[i * 3], this.p[i * 3 + 1], this.p[i * 3 + 2]);
      _s.set(s, s, s);
      _m.compose(_p, _q, _s);
      m.setMatrixAt(k++, _m);
    }
    m.count = k;
    m.visible = k > 0;
    if (k) {
      m.instanceMatrix.needsUpdate = true;
      this.mat.uniforms.uT.value += rdt;
    }
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < N; i++) {
      this.p[i * 3] -= dx;
      this.p[i * 3 + 2] -= dz;
    }
  }

  clear(): void {
    this.t.fill(-1);
  }

  dispose(): void {
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh.geometry.dispose();
      this.mesh.dispose();
    }
    this.mat?.dispose();
    this.mesh = null;
    this.mat = null;
  }
}

const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3();
const _m = new THREE.Matrix4();
