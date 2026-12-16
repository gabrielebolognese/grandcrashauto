import * as THREE from 'three';
import { CONFIG } from '../../config';
import { warmMaterials } from '../../core/warm';
import type { GameContext } from '../../game/contracts';
import { neonDistrictAt, newNeonDistrict } from '../../terrain/neon/districts';
import { NEON } from '../../terrain/neon/kit';
import { neonAt } from './gen';
import { createTubeGeometry, createTubeMaterial } from './materials';
import type { StickPool } from './sticks';
import { len2 } from '../../core/math';

/**
 * B23 · Laser fences along the realm's roads: posts every 24 m a few metres off both shoulders of every highway /
 * country road edge within ~700 m, three horizontal laser beams per span in the district colour. Core + halo tubes
 * (2 instanced draws). A car (or anything you drive / fly low) crossing a span SNAPS it: the beams whip apart into
 * glowing sticks, sparks spray, an electric arc jumps between the two posts (E03's `arc`), a zap. Blasts snap the
 * spans they reach. Snapped spans stay snapped (positional keys, ABSOLUTE). Rebuilt every second from the road graph
 * (LOCAL), so the floating origin is handled by the rebuild + core's shift of the meshes in between.
 */

const MAX = 2400;
const SPACING = 24;
const RANGE = 700;
const HEIGHTS = [0.55, 1.15, 1.75];

interface Span {
  key: string;
  ax: number;
  az: number;
  bx: number;
  bz: number;
  y: number;
  district: number;
}

const DQ = newNeonDistrict();
const _c = new THREE.Color();
const _s1 = new THREE.Vector3();
const _s2 = new THREE.Vector3();
const _d = new THREE.Vector3();
const _b = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _x = new THREE.Vector3(1, 0, 0);
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _n = new THREE.Vector3(0, 1, 0);

type Arc = { arc?(from: THREE.Vector3, to: THREE.Vector3, width?: number, life?: number): boolean };

export class NeonFences {
  readonly core: THREE.InstancedMesh;
  readonly halo: THREE.InstancedMesh;
  private readonly geo: THREE.BufferGeometry;
  private readonly mats: THREE.ShaderMaterial[];
  /** Spans drawn now (LOCAL at the last rebuild). */
  private readonly spans: Span[] = [];
  readonly snapped = new Set<string>();
  private n = 0;
  private t = 0;
  private readonly prev = new THREE.Vector3();
  private hasPrev = false;
  snaps = 0;
  private offs: (() => void)[] = [];

  constructor(private readonly ctx: GameContext, private readonly sticks: StickPool) {
    this.geo = createTubeGeometry(5);
    const core = createTubeMaterial(false);
    const halo = createTubeMaterial(true);
    halo.uniforms.uHaloMul.value = 3.2;
    this.mats = [core, halo];
    this.core = new THREE.InstancedMesh(this.geo, core, MAX);
    this.halo = new THREE.InstancedMesh(this.geo, halo, MAX);
    this.core.setColorAt(0, _c.setRGB(1, 1, 1));
    this.halo.instanceMatrix = this.core.instanceMatrix;
    this.halo.instanceColor = this.core.instanceColor;
    for (const m of [this.core, this.halo]) {
      m.frustumCulled = false;
      m.count = 0;
      m.visible = false;
      m.userData.perfOwner = 'neon';
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    }
    this.core.name = 'neon.fences';
    this.halo.name = 'neon.fenceHalos';
    this.halo.renderOrder = 2;
  }

  init(): void {
    this.ctx.engine.scene.add(this.core, this.halo);
    warmMaterials(this.ctx, this.mats.map((material) => ({ material, instanced: 'color' as const })));
    this.offs.push(
      this.ctx.events.on('damage.restored', (e) => {
        if (e.near) return; // T1 hook (HEALTH-245): a partial restore (one chain site) must not mend every fence
        this.snapped.clear();
        this.t = 0;
      }),
      this.ctx.events.on('carReset', () => {
        this.hasPrev = false;
      }),
    );
  }

  private tube(ax: number, ay: number, az: number, bx: number, by: number, bz: number, r: number, col: THREE.Color): void {
    if (this.n >= MAX) return;
    _d.set(bx - ax, by - ay, bz - az);
    const L = _d.length();
    if (L < 1e-3) return;
    _b.copy(_d).multiplyScalar(1 / L);
    _s1.crossVectors(_b, Math.abs(_b.y) < 0.9 ? _up : _x).normalize();
    _s2.crossVectors(_s1, _b);
    _s1.multiplyScalar(r);
    _s2.multiplyScalar(r);
    const e = this.core.instanceMatrix.array as Float32Array;
    const i = this.n * 16;
    e[i] = _s1.x;
    e[i + 1] = _s1.y;
    e[i + 2] = _s1.z;
    e[i + 3] = 0;
    e[i + 4] = _d.x;
    e[i + 5] = _d.y;
    e[i + 6] = _d.z;
    e[i + 7] = 0;
    e[i + 8] = _s2.x;
    e[i + 9] = _s2.y;
    e[i + 10] = _s2.z;
    e[i + 11] = 0;
    e[i + 12] = ax;
    e[i + 13] = ay;
    e[i + 14] = az;
    e[i + 15] = 1;
    this.core.setColorAt(this.n, col);
    this.n++;
  }

  /** Per frame. `active` = in the realm (sky weight). */
  update(dt: number, active: boolean): void {
    this.t -= this.ctx.engine.realDt ?? dt;
    if (this.t <= 0) {
      this.t = 1;
      this.rebuild(active);
    }
    if (this.spans.length) this.cutTest();
  }

  private rebuild(active: boolean): void {
    this.spans.length = 0;
    this.n = 0;
    const f = this.ctx.control?.active?.focus ?? this.ctx.engine.camera.position;
    const g = active ? this.ctx.highways?.graph : null;
    const o = this.ctx.origin.offset;
    if (g) {
      const R2 = RANGE * RANGE;
      for (const e of g.edges) {
        if (!e || !e.points || e.points.length < 2 || e.kind === 'lot' || e.kind === 'ramp') continue;
        const pts = e.points;
        // quick reject on the edge's end points + middle
        const m = pts[pts.length >> 1];
        if ((m.x - f.x) * (m.x - f.x) + (m.z - f.z) * (m.z - f.z) > (RANGE + 3000) * (RANGE + 3000)) continue;
        if (!neonAt(m.x + o.x, m.z + o.z, CONFIG.game.seed, 0.5)) continue;
        const off = (e.width ?? 8) * 0.5 + 3.5;
        // walk the polyline, a post every SPACING m on both sides (none within 30 m of a junction: crossing roads)
        let total = 0;
        for (let i = 0; i < pts.length - 1; i++) total += len2(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
        let along = 0;
        let carry = 0;
        let px0 = NaN;
        let pz0 = NaN;
        let py0 = 0;
        let qx0 = NaN;
        let qz0 = NaN;
        let qy0 = 0;
        for (let i = 0; i < pts.length - 1; i++) {
          const a = pts[i];
          const b = pts[i + 1];
          const sx = b.x - a.x;
          const sz = b.z - a.z;
          const L = len2(sx, sz);
          if (L < 0.1) continue;
          if (carry >= L) {
            carry -= L;
            along += L;
            continue;
          }
          const nx = -sz / L;
          const nz = sx / L;
          for (let s = carry; s < L; s += SPACING) {
            const u = s / L;
            const cx = a.x + sx * u;
            const cz = a.z + sz * u;
            const cy = a.y + (b.y - a.y) * u;
            const at = along + s;
            const near = at > 30 && at < total - 30 && (cx - f.x) * (cx - f.x) + (cz - f.z) * (cz - f.z) < R2;
            // the two sides
            const lx = cx + nx * off;
            const lz = cz + nz * off;
            const rx = cx - nx * off;
            const rz = cz - nz * off;
            if (near) {
              if (px0 === px0) this.span(px0, py0, pz0, lx, cy, lz);
              if (qx0 === qx0) this.span(qx0, qy0, qz0, rx, cy, rz);
              px0 = lx;
              pz0 = lz;
              py0 = cy;
              qx0 = rx;
              qz0 = rz;
              qy0 = cy;
            } else {
              px0 = NaN;
              qx0 = NaN;
            }
          }
          carry = SPACING - ((L - carry) % SPACING);
          if (carry >= SPACING) carry = 0;
          along += L;
        }
        if (this.n >= MAX - 8) break;
      }
    }
    for (const m of [this.core, this.halo]) {
      m.position.set(0, 0, 0);
      m.count = this.n;
      m.visible = this.n > 0;
    }
    this.core.instanceMatrix.needsUpdate = true;
    if (this.core.instanceColor) this.core.instanceColor.needsUpdate = true;
  }

  /** One span (post at its start + 3 beams to the next post), unless snapped. LOCAL. */
  private span(ax: number, ay: number, az: number, bx: number, by: number, bz: number): void {
    const o = this.ctx.origin.offset;
    const mx = (ax + bx) * 0.5 + o.x;
    const mz = (az + bz) * 0.5 + o.z;
    const key = `${Math.round(mx / 4)}_${Math.round(mz / 4)}`;
    // the post stands even when its beams are cut
    this.tube(ax, ay, az, ax, ay + 2.1, az, 0.09, _c.set(0x3a3150).multiplyScalar(1.2));
    this.tube(ax, ay + 2.05, az, ax, ay + 2.25, az, 0.14, _c.set(NEON.whiteHot).multiplyScalar(3));
    if (this.snapped.has(key)) return;
    const d = neonDistrictAt(mx, mz, DQ, CONFIG.game.seed).index;
    _c.setRGB(DQ.r, DQ.g, DQ.b, THREE.SRGBColorSpace).multiplyScalar(4);
    for (const h of HEIGHTS) this.tube(ax, ay + h, az, bx, by + h, bz, 0.035, _c);
    this.spans.push({ key, ax, az, bx, bz, y: (ay + by) * 0.5, district: d });
  }

  /** Did the thing you control cross a span since the last frame? */
  private cutTest(): void {
    const f = this.ctx.control?.active?.focus;
    if (!f) return;
    if (!this.hasPrev) {
      this.prev.copy(f);
      this.hasPrev = true;
      return;
    }
    const px = this.prev.x;
    const pz = this.prev.z;
    const qx = f.x;
    const qz = f.z;
    const mv = len2(qx - px, qz - pz);
    this.prev.copy(f);
    if (mv < 0.05 || mv > 120) return;
    for (const s of this.spans) {
      if (f.y > s.y + 2.4 || f.y < s.y - 1.5) continue;
      // 2D segment intersection: path p→q vs span a→b
      const rX = qx - px;
      const rZ = qz - pz;
      const sX = s.bx - s.ax;
      const sZ = s.bz - s.az;
      const den = rX * sZ - rZ * sX;
      if (Math.abs(den) < 1e-6) continue;
      const t = ((s.ax - px) * sZ - (s.az - pz) * sX) / den;
      const u = ((s.ax - px) * rZ - (s.az - pz) * rX) / den;
      if (t < 0 || t > 1 || u < 0 || u > 1) continue;
      this.snap(s, px + rX * t, pz + rZ * t, mv);
      break;
    }
  }

  /** Blasts snap every span they reach (LOCAL centre). */
  blastAt(p: THREE.Vector3, radius: number): void {
    if (!this.spans.length) return;
    const r2 = (radius * 0.9) * (radius * 0.9);
    for (let k = this.spans.length - 1; k >= 0; k--) {
      const s = this.spans[k];
      const mx = (s.ax + s.bx) * 0.5 - p.x;
      const mz = (s.az + s.bz) * 0.5 - p.z;
      if (mx * mx + mz * mz < r2) this.snap(s, (s.ax + s.bx) * 0.5, (s.az + s.bz) * 0.5, 30, true);
    }
  }

  private snap(s: Span, x: number, z: number, speed: number, quiet = false): void {
    if (this.snapped.has(s.key)) return;
    this.snapped.add(s.key);
    this.snaps++;
    const idx = this.spans.indexOf(s);
    if (idx >= 0) this.spans.splice(idx, 1);
    this.t = 0; // rebuild next frame (the beams vanish)
    // the beams whip apart into glowing sticks
    const pool = this.sticks;
    const o = this.ctx.origin.offset;
    pool.begin(x + o.x, z + o.z);
    neonDistrictAt(x + o.x, z + o.z, DQ, CONFIG.game.seed);
    _c.setRGB(DQ.r, DQ.g, DQ.b, THREE.SRGBColorSpace).multiplyScalar(3);
    const dx = s.bx - s.ax;
    const dz = s.bz - s.az;
    const L = len2(dx, dz) || 1;
    for (const h of HEIGHTS) {
      for (let k = 0; k < 4; k++) {
        const u = (k + 0.5) / 4;
        const sx = s.ax + dx * u;
        const sz = s.az + dz * u;
        const side = u < 0.5 ? -1 : 1;
        pool.spawn({
          x: sx, y: s.y + h, z: sz,
          vx: (dx / L) * side * (4 + Math.random() * 6) + (Math.random() - 0.5) * 4, vy: 2 + Math.random() * 5, vz: (dz / L) * side * (4 + Math.random() * 6) + (Math.random() - 0.5) * 4,
          dx: dx / L, dy: 0, dz: dz / L, len: L / 4 * 0.9, thick: 0.05, ground: s.y + 0.05, gravity: 9.8,
          r: _c.r, g: _c.g, b: _c.b, life: 2.2 + Math.random(),
        });
      }
    }
    // sparks + an electric arc between the two posts
    _p.set(x, s.y + 1.2, z);
    try {
      this.ctx.fx.sparks(_p, _n, Math.min(1, 0.5 + speed / 60));
    } catch {
      /* fx */
    }
    const ss = (this.ctx.features as unknown as { stormstrike?: Arc }).stormstrike;
    try {
      _p.set(s.ax, s.y + 2.15, s.az);
      _q.set(s.bx, s.y + 2.15, s.bz);
      ss?.arc?.(_p, _q, 0.12, 0.45);
    } catch {
      /* E03 absent */
    }
    if (!quiet) {
      // F05's zap crackle (Audio T4 hook)
      this.ctx.events.emit('lightning.sfx', { kind: 'zap', position: _p.set(x, s.y + 1.2, z), radius: 0.6 });
      this.ctx.events.emit('vibrate', { pattern: [15, 10, 25] });
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
    this.core.removeFromParent();
    this.halo.removeFromParent();
    this.geo.dispose();
    for (const m of this.mats) m.dispose();
  }
}
