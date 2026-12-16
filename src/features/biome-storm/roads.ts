import * as THREE from 'three';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import type { RealmTarget } from './core';
import { rodGeo, stormInstanced } from './models';

/**
 * B25 · lightning rods along the storm roads (R02's storm road style asks for one every 100 m): 16 m masts with a
 * glowing tip on both shoulders of every highway edge within 1.4 km of you (stable spots: every 100 m of arc length
 * from the edge start), one instanced draw. They are E03 targets, and while you drive a storm road a quarter of the
 * realm's bolts hit a rod ahead of you, so the strikes walk along the shoulders beside you.
 */

const MAX = 96;
const ROD_H = 16;
const SPACING = 100;
const RANGE = 1400;
const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);
const _f = new THREE.Vector3();

export class RoadRods {
  readonly mesh: THREE.InstancedMesh;
  readonly targets: RealmTarget[] = [];
  /** Rod tips (LOCAL) parallel to targets: x, y, z. */
  private pts = new Float64Array(MAX * 3);
  private n = 0;
  private flash = new Float32Array(MAX);
  private scanT = 0;
  private lastX = NaN;
  private lastZ = NaN;
  private lastV = -1;
  private flashDirty = false;
  stats = { rods: 0 };

  constructor(private ctx: GameContext) {
    this.mesh = stormInstanced(rodGeo(), MAX, 'biomeStorm');
    this.mesh.name = 'storm.rods';
  }

  private pool: RealmTarget[] = [];

  update(dt: number, px: number, pz: number, on: boolean): void {
    if (!on) {
      if (this.n) this.clear();
      return;
    }
    this.scanT -= dt;
    const hw = this.ctx.highways;
    const v = hw?.graphVersion ?? -1;
    if (this.scanT <= 0 && (!(len2(px - this.lastX, pz - this.lastZ) < 200) || v !== this.lastV)) {
      this.scanT = 1;
      this.lastX = px;
      this.lastZ = pz;
      this.lastV = v;
      this.scan(px, pz);
    }
    if (this.flashDirty) {
      this.flashDirty = false;
      const fa = this.mesh.geometry.getAttribute('aFlash') as THREE.InstancedBufferAttribute;
      let any = false;
      for (let i = 0; i < this.n; i++) {
        const f = this.flash[i];
        if (f <= 0) continue;
        this.flash[i] = Math.max(0, f - dt * 1.5);
        fa.setX(i, this.flash[i]);
        any = true;
      }
      fa.needsUpdate = true;
      this.flashDirty = any;
    }
  }

  /** Rods every 100 m of arc length on both shoulders of the highway edges near (px, pz) LOCAL. */
  private scan(px: number, pz: number): void {
    const g = this.ctx.highways?.graph;
    let n = 0;
    if (g?.edges) {
      for (const e of g.edges) {
        const pts = e?.points;
        if (!pts || pts.length < 2 || n >= MAX) continue;
        // cheap reject: the edge's ends + its length
        const a0 = pts[0];
        const a1 = pts[pts.length - 1];
        if (Math.min(len2(a0.x - px, a0.z - pz), len2(a1.x - px, a1.z - pz)) > RANGE + 6000) continue;
        const off = e.width * 0.5 + 3.5;
        let acc = 0;
        let next = SPACING;
        for (let i = 0; i < pts.length - 1 && n < MAX; i++) {
          const a = pts[i];
          const b = pts[i + 1];
          const dx = b.x - a.x;
          const dz = b.z - a.z;
          const L = len2(dx, dz);
          if (L < 1e-3) continue;
          while (next <= acc + L && n < MAX) {
            const t = (next - acc) / L;
            const x = a.x + dx * t;
            const z = a.z + dz * t;
            const y = a.y + (b.y - a.y) * t;
            next += SPACING;
            if (Math.abs(x - px) > RANGE || Math.abs(z - pz) > RANGE) continue;
            // left and right shoulders alternate (one rod per 100 m, both sides every 200 m)
            const side = Math.round(next / SPACING) % 2 === 0 ? 1 : -1;
            const nx = (-dz / L) * off * side;
            const nz = (dx / L) * off * side;
            this.place(n++, x + nx, y - 0.3, z + nz);
          }
          acc += L;
        }
      }
    }
    this.n = n;
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.targets.length = 0;
    for (let i = 0; i < n; i++) {
      let T = this.pool[i];
      if (!T) T = this.pool[i] = { x: 0, y: 0, z: 0, height: ROD_H, mul: 2, kind: 'rod', rec: i };
      T.x = this.pts[i * 3];
      T.y = this.pts[i * 3 + 1];
      T.z = this.pts[i * 3 + 2];
      this.targets.push(T);
    }
    this.stats.rods = n;
  }

  private place(i: number, x: number, y: number, z: number): void {
    const gp = this.mesh.position;
    _m.compose(_p.set(x - gp.x, y - gp.y, z - gp.z), _q.identity(), _s);
    this.mesh.setMatrixAt(i, _m);
    this.pts[i * 3] = x;
    this.pts[i * 3 + 1] = y + ROD_H;
    this.pts[i * 3 + 2] = z;
    this.flash[i] = 0;
  }

  /** A rod ahead of you (LOCAL camera forward cone, 80–450 m) for the walking strikes, or null. */
  ahead(px: number, pz: number): RealmTarget | null {
    if (!this.n) return null;
    this.ctx.engine.camera.getWorldDirection(_f);
    _f.y = 0;
    if (_f.lengthSq() < 1e-6) return null;
    _f.normalize();
    let best: RealmTarget | null = null;
    let bs = -Infinity;
    for (let i = 0; i < this.n; i++) {
      const T = this.targets[i];
      const dx = T.x - px;
      const dz = T.z - pz;
      const d = len2(dx, dz);
      if (d < 80 || d > 450) continue;
      const c = (dx * _f.x + dz * _f.z) / d;
      if (c < 0.45) continue;
      const s = c + Math.random() * 0.6;
      if (s > bs) {
        bs = s;
        best = T;
      }
    }
    return best;
  }

  /** A bolt connected at a LOCAL point: the rod there flares. */
  onStrike(p: THREE.Vector3): void {
    for (let i = 0; i < this.n; i++) {
      const dx = this.pts[i * 3] - p.x;
      const dz = this.pts[i * 3 + 2] - p.z;
      if (dx * dx + dz * dz > 36 || Math.abs(this.pts[i * 3 + 1] - p.y) > 12) continue;
      this.flash[i] = 3;
      this.flashDirty = true;
      return;
    }
  }

  shift(dx: number, dz: number): void {
    for (let i = 0; i < this.n; i++) {
      this.pts[i * 3] -= dx;
      this.pts[i * 3 + 2] -= dz;
    }
    for (const T of this.targets) {
      T.x -= dx;
      T.z -= dz;
    }
    this.lastX -= dx;
    this.lastZ -= dz;
  }

  clear(): void {
    this.n = 0;
    this.mesh.count = 0;
    this.targets.length = 0;
    this.stats.rods = 0;
    this.lastX = NaN;
  }

  dispose(): void {
    this.clear();
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    this.mesh.dispose();
  }
}
