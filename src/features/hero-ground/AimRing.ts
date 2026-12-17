import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

const SEG = 96;

/**
 * T8-N04 · the aim ring: a glowing ribbon that hugs the ground (heights resampled at ~15 Hz when the centre moves or
 * the radius grows) + 24 short crack ticks pointing out. ONE additive mesh, top-level (the origin shift moves it; the
 * owner shifts its cached centre). Amber = good ground, red = nothing to grab here (water).
 */
export class AimRing {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.MeshBasicMaterial;
  private readonly pos: Float32Array;
  private readonly attr: THREE.BufferAttribute;
  private readonly c = new THREE.Vector3();
  private r = 0;
  private resampleT = 0;
  private pulse = 0;

  constructor(private ctx: GameContext) {
    // ribbon (SEG × 2 vertices) + 24 ticks (4 vertices each)
    const nV = SEG * 2 + 24 * 4;
    this.pos = new Float32Array(nV * 3);
    const idx: number[] = [];
    for (let i = 0; i < SEG; i++) {
      const a = i * 2, b = ((i + 1) % SEG) * 2;
      idx.push(a, b, b + 1, a, b + 1, a + 1);
    }
    for (let k = 0; k < 24; k++) {
      const o = SEG * 2 + k * 4;
      idx.push(o, o + 1, o + 2, o, o + 2, o + 3);
    }
    const g = new THREE.BufferGeometry();
    this.attr = new THREE.BufferAttribute(this.pos, 3);
    this.attr.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.attr);
    g.setIndex(idx);
    this.material = new THREE.MeshBasicMaterial({
      color: 0xffb04a,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
      fog: false,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.name = 'heroGround-aim';
    this.mesh.userData.owner = 'heroGround';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 2;
    this.mesh.visible = false;
  }

  /** Show / move the ring (LOCAL centre on the ground, radius m). ok false = red. Call every frame while aiming. */
  show(c: THREE.Vector3, r: number, ok: boolean, realDt: number): void {
    const moved = this.c.distanceToSquared(c) > 4 || Math.abs(r - this.r) > 0.6;
    this.resampleT -= realDt;
    if (!this.mesh.visible || (moved && this.resampleT <= 0)) {
      this.c.copy(c);
      this.r = r;
      this.resampleT = 1 / 15;
      this.rebuild();
    }
    this.pulse += realDt;
    this.material.color.setHex(ok ? 0xffb04a : 0xff3b30);
    this.material.opacity = 0.55 + 0.35 * Math.sin(this.pulse * 9) ** 2;
    this.mesh.visible = true;
  }

  hide(): void {
    this.mesh.visible = false;
  }

  shift(dx: number, dz: number): void {
    this.c.x -= dx;
    this.c.z -= dz;
  }

  private rebuild(): void {
    const w = this.ctx.world;
    const { c, r, pos } = this;
    const half = Math.max(0.6, r * 0.018);
    this.mesh.position.copy(c);
    const gy = (x: number, z: number) => {
      const g = w.groundHeightAt(x, z);
      return (Number.isFinite(g) ? g : c.y) - c.y + 0.35;
    };
    for (let i = 0; i < SEG; i++) {
      const a = (i / SEG) * Math.PI * 2;
      const sx = Math.sin(a), sz = Math.cos(a);
      const y = gy(c.x + sx * r, c.z + sz * r);
      const o = i * 6;
      pos[o] = sx * (r - half);
      pos[o + 1] = y;
      pos[o + 2] = sz * (r - half);
      pos[o + 3] = sx * (r + half);
      pos[o + 4] = y;
      pos[o + 5] = sz * (r + half);
    }
    for (let k = 0; k < 24; k++) {
      const a = (k / 24) * Math.PI * 2 + 0.07;
      const sx = Math.sin(a), sz = Math.cos(a);
      const r0 = r + half, r1 = r + half + Math.max(2, r * 0.09);
      const tx = sz * half * 0.5, tz = -sx * half * 0.5;
      const y = gy(c.x + sx * r1, c.z + sz * r1);
      const o = (SEG * 2 + k * 4) * 3;
      pos[o] = sx * r0 - tx;
      pos[o + 1] = y;
      pos[o + 2] = sz * r0 - tz;
      pos[o + 3] = sx * r0 + tx;
      pos[o + 4] = y;
      pos[o + 5] = sz * r0 + tz;
      pos[o + 6] = sx * r1;
      pos[o + 7] = y;
      pos[o + 8] = sz * r1;
      pos[o + 9] = sx * r1;
      pos[o + 10] = y;
      pos[o + 11] = sz * r1;
    }
    this.attr.needsUpdate = true;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.material.dispose();
  }
}
