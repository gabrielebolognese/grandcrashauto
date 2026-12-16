import * as THREE from 'three';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import type { SpawnHandle } from '../../game/registry';
import { SPAWN } from './config';

/**
 * G04 · INCOMING: under every item of a sky drop, a glowing target ring on the ground that tightens and brightens
 * as the item falls, pulsing faster near the end; gone when it lands (or dies). One instanced additive draw for all.
 * Positions are re-read from the spawn handles every frame (LOCAL, the owners keep them origin-shifted); the ground
 * height under each marker is re-sampled at 4 Hz.
 */
interface Marker {
  handle: SpawnHandle;
  foot: number;
  startH: number;
  ground: number;
  sampleT: number;
  age: number;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
const _s = new THREE.Vector3();
const _c = new THREE.Color();
const HOT = new THREE.Color('#ff5a3c');
const WARM = new THREE.Color('#ffd23a');

export class Markers {
  private mesh: THREE.InstancedMesh | null = null;
  private mat: THREE.MeshBasicMaterial | null = null;
  private geo: THREE.RingGeometry | null = null;
  private list: Marker[] = [];
  private t = 0;

  constructor(private readonly ctx: GameContext) {}

  init(): void {
    const max = Math.max(4, Math.round(SPAWN.markerMax));
    this.geo = new THREE.RingGeometry(0.87, 1, 40, 1);
    this.mat = new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4, side: THREE.DoubleSide, fog: false,
    });
    const mesh = (this.mesh = new THREE.InstancedMesh(this.geo, this.mat, max));
    mesh.count = 0;
    mesh.visible = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = 6;
    mesh.setColorAt(0, _c.set(0xffffff));
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.userData.noOriginShift = true; // rebuilt from the handles every frame
    mesh.userData.owner = 'spawn';
    mesh.name = 'god.spawn.markers';
    this.ctx.engine.scene.add(mesh);
    warmMaterials(this.ctx, [{ material: this.mat, instanced: 'color' }]);
  }

  /** Track a falling item (its handle reports where it is). */
  add(handle: SpawnHandle, foot: number, startH: number): void {
    if (!this.mesh || !SPAWN.markers) return;
    if (this.list.length >= this.mesh.instanceMatrix.count) return;
    const p = handle.position;
    const g = p ? ground(this.ctx, p.x, p.z) : 0;
    this.list.push({ handle, foot: Math.max(1.2, Math.min(18, foot)), startH: Math.max(10, startH), ground: g, sampleT: 0.25, age: 0 });
  }

  update(dt: number): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const list = this.list;
    if (!list.length) {
      if (mesh.visible) mesh.visible = false;
      return;
    }
    this.t += dt;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      m.age += dt;
      let p: THREE.Vector3 | null = null;
      try {
        p = m.handle.alive ? m.handle.position : null;
      } catch {
        p = null;
      }
      m.sampleT -= dt;
      if (p && m.sampleT <= 0) {
        m.sampleT = 0.25;
        m.ground = ground(this.ctx, p.x, p.z);
      }
      const h = p ? p.y - m.ground : 0;
      if (!p || h < 1.2 || m.age > 25) continue; // landed / gone: dropped below (compaction)
      const k = Math.max(0, Math.min(1, h / m.startH)); // 1 = just dropped, 0 = landing
      // small and faint while it is high (a batch of 25 must not paint the road), tight and hot just before impact
      const r = m.foot * 1.15 + k * (2.5 + m.foot * 1.5);
      const pulse = 0.5 + 0.5 * Math.sin(this.t * (6 + (1 - k) * 22) + i);
      const glow = (0.12 + (1 - k) * (1 - k) * 0.85) * (0.7 + 0.3 * pulse);
      _p.set(p.x, m.ground + 0.18, p.z);
      _m.compose(_p, _q, _s.set(r, r, 1));
      mesh.setMatrixAt(n, _m);
      _c.copy(WARM).lerp(HOT, 1 - k).multiplyScalar(glow);
      mesh.setColorAt(n, _c);
      list[n++] = m;
    }
    list.length = n;
    mesh.count = n;
    mesh.visible = n > 0;
    if (n) {
      mesh.instanceMatrix.clearUpdateRanges();
      mesh.instanceMatrix.addUpdateRange(0, n * 16);
      mesh.instanceMatrix.needsUpdate = true;
      const ic = mesh.instanceColor;
      if (ic) {
        ic.clearUpdateRanges();
        ic.addUpdateRange(0, n * 3);
        ic.needsUpdate = true;
      }
    }
  }

  get count(): number {
    return this.list.length;
  }

  clear(): void {
    this.list.length = 0;
    if (this.mesh) {
      this.mesh.count = 0;
      this.mesh.visible = false;
    }
  }

  dispose(): void {
    this.clear();
    this.mesh?.removeFromParent();
    this.mesh?.dispose();
    this.mesh = null;
    this.geo?.dispose();
    this.geo = null;
    // the material stays (warmed program)
  }
}

function ground(ctx: GameContext, x: number, z: number): number {
  try {
    const g = ctx.world.groundHeightAt(x, z);
    return Number.isFinite(g) ? g : 0;
  } catch {
    return 0;
  }
}
