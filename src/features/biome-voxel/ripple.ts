import * as THREE from 'three';
import { addUpdateRange } from '../../core/nogc';
import type { GameContext } from '../../game/contracts';
import { VOX_COL, voxCol } from '../../terrain/gen/voxel';
import type { CubeSystem } from './cubes';

/**
 * B22 · block ripples (the touch nobody asked for): a big blast in the Voxel lands sends a SQUARE shockwave through
 * the ground. The top block of every 4 m column on the expanding square ring (Chebyshev distance on the column grid)
 * pops up out of the terrain and drops back as the ring passes, like a wave running through a sheet of pixels,
 * over piles too. ONE InstancedMesh of the bevelled cube (shared geometry / material), ≤ 3 ripples, ≤ 1,600 blocks a
 * frame, ABSOLUTE centres, anchor-relative matrices (noOriginShift).
 */

const CAP = 1600;
const MAXR = 3;

interface Ripple {
  on: boolean;
  /** Centre column (ABSOLUTE column indices). */
  ci: number;
  cj: number;
  r: number;
  speed: number;
  max: number;
  amp: number;
}

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(VOX_COL, VOX_COL, VOX_COL);
const _c = new THREE.Color();
const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
const GRASS = new THREE.Color().setHex(0x7ed46a);
const MEADOW = new THREE.Color().setHex(0xa8e07a);
const STONE = new THREE.Color().setHex(0x9aa0aa);
const SNOW = new THREE.Color().setHex(0xf4f8ff);

export class BlockRipples {
  readonly mesh: THREE.InstancedMesh;
  private readonly rips: Ripple[] = [];
  private ancX = 0;
  private ancZ = 0;
  private lastN = 0;
  stats = { ripples: 0, blocks: 0 };

  constructor(private ctx: GameContext, private cubes: CubeSystem) {
    const m = new THREE.InstancedMesh(cubes.geometry, cubes.material, CAP);
    m.name = 'voxel.ripples';
    m.userData.owner = 'voxel';
    m.userData.noOriginShift = true;
    m.frustumCulled = false;
    m.castShadow = false;
    m.receiveShadow = true;
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 3), 3);
    m.instanceColor.setUsage(THREE.DynamicDrawUsage);
    m.count = 0;
    m.visible = false;
    this.mesh = m;
    for (let i = 0; i < MAXR; i++) this.rips.push({ on: false, ci: 0, cj: 0, r: 0, speed: 0, max: 0, amp: 0 });
  }

  /** A square shockwave from a LOCAL point (blast radius R). */
  start(x: number, z: number, R: number): void {
    const o = this.ctx.origin.offset;
    let r = this.rips.find((q) => !q.on);
    if (!r) r = this.rips.reduce((a, b) => (b.r > a.r ? b : a));
    r.on = true;
    r.ci = voxCol(x + o.x);
    r.cj = voxCol(z + o.z);
    r.r = 4;
    r.speed = 52 + R * 0.6;
    r.max = Math.min(170, 30 + R * 3.8);
    r.amp = Math.min(4.2, 1.2 + R * 0.08);
  }

  update(dt: number): void {
    let any = false;
    for (const r of this.rips) if (r.on) any = true;
    if (!any) {
      if (this.lastN) {
        this.mesh.count = 0;
        this.mesh.visible = false;
        this.lastN = 0;
      }
      this.stats.ripples = 0;
      return;
    }
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    const f = ctx.control?.active?.focus ?? ctx.engine.camera.position;
    this.ancX = f.x + o.x;
    this.ancZ = f.z + o.z;
    this.mesh.position.set(this.ancX - o.x, 0, this.ancZ - o.z);
    this.mesh.updateMatrix();
    const m = this.mesh;
    let n = 0;
    let live = 0;
    for (const r of this.rips) {
      if (!r.on) continue;
      r.r += r.speed * dt;
      if (r.r > r.max + 8) {
        r.on = false;
        continue;
      }
      live++;
      const fade = 1 - Math.min(1, r.r / r.max);
      const k0 = Math.max(1, Math.floor((r.r - 9) / VOX_COL));
      const k1 = Math.floor(r.r / VOX_COL);
      for (let k = k0; k <= k1 && n < CAP; k++) {
        // bump: a sine over the 9 m behind the front
        const u = (r.r - k * VOX_COL) / 9;
        if (u <= 0 || u >= 1) continue;
        const bump = r.amp * Math.sin(Math.PI * u) * (0.25 + 0.75 * fade);
        if (bump < 0.12) continue;
        // the 8k columns of the square ring at Chebyshev distance k
        for (let s = 0; s < 8 * k && n < CAP; s++) {
          let di: number;
          let dj: number;
          const side = Math.floor(s / (2 * k));
          const t = (s % (2 * k)) - k;
          if (side === 0) {
            di = t;
            dj = -k;
          } else if (side === 1) {
            di = k;
            dj = t;
          } else if (side === 2) {
            di = -t;
            dj = k;
          } else {
            di = -k;
            dj = -t;
          }
          const ax = VOX_COL * (r.ci + di) + 1;
          const az = VOX_COL * (r.cj + dj) + 1;
          const g = this.cubes.floorAt(ax, az);
          _p.set(ax - this.ancX, g - VOX_COL * 0.5 + bump, az - this.ancZ);
          _m.compose(_p, _q, _s);
          m.setMatrixAt(n, _m);
          if (g > 380) _c.copy(SNOW);
          else if (g > 270) _c.copy(STONE);
          else _c.copy((r.ci + di + r.cj + dj) & 1 ? GRASS : MEADOW);
          m.setColorAt(n, _c);
          n++;
        }
      }
    }
    for (let i = n; i < this.lastN; i++) m.setMatrixAt(i, ZERO);
    const hi = Math.max(n, this.lastN);
    if (hi > 0) {
      addUpdateRange(m.instanceMatrix, 0, hi * 16);
      m.instanceMatrix.needsUpdate = true;
      if (m.instanceColor) {
        addUpdateRange(m.instanceColor, 0, hi * 3);
        m.instanceColor.needsUpdate = true;
      }
    }
    m.count = hi;
    m.visible = hi > 0;
    this.lastN = n;
    this.stats.ripples = live;
    this.stats.blocks = n;
  }

  clear(): void {
    for (const r of this.rips) r.on = false;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.dispose();
  }
}
