import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../core/Physics';
import { reportError } from '../../core/debugOverlay';
import type { GameContext } from '../../game/contracts';
import { DF } from './config';
import { WAVE_UNIFORMS } from './material';
import type { Chunks } from './Shatter';
import { crack, crackles, creakSound } from './sound';

/**
 * T4-N09 · the frozen wave: a tsunami caught mid-break. The crest polyline of an E04 wave (Wave.crest) is resampled
 * every ~9 m into stations (ABSOLUTE x/z, base y, height H, travel direction u) and swept with a curl profile: the long
 * back slope (a ramp from the sea ice), the crest, the lip thrown forward and hanging over the beach, the barrel
 * hollow under it and the concave face (a quarter-pipe). ONE mesh (≤ ~12k triangles), translucent-looking ice
 * (vertex colours: thin lip bright cyan, crest frozen foam, thick body deep blue-green). Colliders: per ~27 m strip
 * one thin convex slab per profile edge, streamed (`ctx.colliders.addStatic('deepfreeze.wave', …)`). Crack = a seam
 * of light racing along it + gunshot cracks; release = the mesh bursts into chunks and the wave finishes its break.
 */

/** Profile (s along u in H units: + = toward the shore; y in H units), back foot → crest → lip tip → barrel → face foot. */
const PS = [-3.0, -2.1, -1.35, -0.75, -0.3, 0.05, 0.45, 0.8, 1.05, 1.17, 1.08, 0.88, 0.62, 0.4, 0.26, 0.22, 0.28, 0.45, 0.72];
const PY = [0.0, 0.1, 0.32, 0.62, 0.88, 1.0, 1.02, 0.93, 0.76, 0.56, 0.5, 0.62, 0.7, 0.64, 0.5, 0.34, 0.17, 0.05, 0.0];
const PM = PS.length;
/** Colour per profile vertex (linear-ish) and the thin-ice glow. */
const COL: [number, number, number][] = [
  [0.42, 0.66, 0.74], [0.44, 0.68, 0.76], [0.48, 0.72, 0.8], [0.55, 0.78, 0.86], [0.7, 0.86, 0.92],
  [0.93, 0.97, 1.0], [0.95, 0.98, 1.0], [0.86, 0.95, 1.0], [0.62, 0.9, 1.0], [0.7, 0.95, 1.0],
  [0.58, 0.88, 0.98], [0.46, 0.8, 0.92], [0.4, 0.74, 0.86], [0.36, 0.68, 0.8], [0.33, 0.64, 0.76],
  [0.32, 0.62, 0.74], [0.34, 0.64, 0.75], [0.4, 0.68, 0.78], [0.5, 0.74, 0.82],
];
const THIN = [0, 0, 0, 0.05, 0.15, 0.3, 0.45, 0.7, 1, 1, 1, 0.8, 0.6, 0.45, 0.3, 0.2, 0.15, 0.1, 0.05];
/** Collider edges (profile index pairs). */
const EDGES: [number, number][] = [
  [0, 2], [2, 3], [3, 4], [4, 5], [5, 6], [6, 7], [7, 8], [8, 9],
  [9, 11], [11, 12], [12, 13], [13, 14], [14, 15], [15, 16], [16, 17], [17, 18],
];

const _v = new THREE.Vector3();
const _vel = new THREE.Vector3();
const rr = (a: number, b: number): number => a + Math.random() * (b - a);

export class IceWave {
  /** live tsunami id held (−1 = none) */
  waveId = -1;
  state: 'none' | 'frozen' | 'cracking' | 'gone' = 'none';
  private mesh: THREE.Mesh | null = null;
  private geo: THREE.BufferGeometry | null = null;
  // stations (ABSOLUTE)
  private sx = new Float64Array(0);
  private sz = new Float64Array(0);
  private sy = new Float32Array(0);
  private sh = new Float32Array(0);
  private su = new Float32Array(0);
  private sw = new Float32Array(0);
  private ns = 0;
  private streams: number[] = [];
  private crackT = 0;
  private damageSum = 0;
  private creakT = 0;
  /** ABSOLUTE centre + max height (status / targets) */
  cx = 0;
  cz = 0;
  maxH = 0;
  lengthM = 0;

  constructor(private ctx: GameContext, private material: THREE.Material, private chunks: Chunks) {}

  /**
   * Build from a crest buffer (stride 7, n samples in ring order): the valid run holding the sample nearest to
   * ABSOLUTE (ax, az), ±DF.waveHalfLen along it. Returns false when there is no usable crest.
   */
  build(waveId: number, buf: Float64Array, n: number, ax: number, az: number): boolean {
    this.clear();
    if (n < 3) return false;
    // nearest valid sample
    let best = -1;
    let bd = Infinity;
    for (let i = 0; i < n; i++) {
      if (!buf[i * 7 + 6]) continue;
      const d = (buf[i * 7] - ax) ** 2 + (buf[i * 7 + 1] - az) ** 2;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0) return false;
    // walk both ways along valid samples (wrapping), up to the half length
    const run: number[] = [best];
    const half = DF.waveHalfLen;
    for (const dir of [-1, 1]) {
      let len = 0;
      let prev = best;
      for (let s = 1; s < n; s++) {
        const i = (((best + dir * s) % n) + n) % n;
        if (!buf[i * 7 + 6] || run.includes(i)) break;
        const seg = Math.sqrt((buf[i * 7] - buf[prev * 7]) ** 2 + (buf[i * 7 + 1] - buf[prev * 7 + 1]) ** 2);
        if (seg > 400) break; // a jump (front → surge mixture far apart): stop the run
        len += seg;
        if (len > half) break;
        if (dir < 0) run.unshift(i);
        else run.push(i);
        prev = i;
      }
    }
    if (run.length < 2) return false;
    // resample to stations
    const step = Math.max(3, DF.waveStep);
    const xs: number[] = [], zs: number[] = [], ys: number[] = [], hs: number[] = [], us: number[] = [], ws: number[] = [];
    for (let r = 0; r < run.length - 1; r++) {
      const a = run[r] * 7, b = run[r + 1] * 7;
      const seg = Math.sqrt((buf[b] - buf[a]) ** 2 + (buf[b + 1] - buf[a + 1]) ** 2);
      const m = Math.max(1, Math.ceil(seg / step));
      for (let k = 0; k < m; k++) {
        const t = k / m;
        xs.push(buf[a] + (buf[b] - buf[a]) * t);
        zs.push(buf[a + 1] + (buf[b + 1] - buf[a + 1]) * t);
        ys.push(buf[a + 2] + (buf[b + 2] - buf[a + 2]) * t);
        hs.push(buf[a + 3] + (buf[b + 3] - buf[a + 3]) * t);
        us.push(buf[a + 4] + (buf[b + 4] - buf[a + 4]) * t);
        ws.push(buf[a + 5] + (buf[b + 5] - buf[a + 5]) * t);
      }
    }
    const last = run[run.length - 1] * 7;
    xs.push(buf[last]);
    zs.push(buf[last + 1]);
    ys.push(buf[last + 2]);
    hs.push(buf[last + 3]);
    us.push(buf[last + 4]);
    ws.push(buf[last + 5]);
    const ns = xs.length;
    if (ns < 3) return false;
    // smooth the height (3 passes), scale, taper the ends
    for (let p = 0; p < 3; p++) for (let i = 1; i < ns - 1; i++) hs[i] = (hs[i - 1] + 2 * hs[i] + hs[i + 1]) / 4;
    let total = 0;
    const along = new Float64Array(ns);
    for (let i = 1; i < ns; i++) {
      total += Math.sqrt((xs[i] - xs[i - 1]) ** 2 + (zs[i] - zs[i - 1]) ** 2);
      along[i] = total;
    }
    const taper = Math.min(DF.waveTaper, total * 0.3);
    this.sx = new Float64Array(ns);
    this.sz = new Float64Array(ns);
    this.sy = new Float32Array(ns);
    this.sh = new Float32Array(ns);
    this.su = new Float32Array(ns);
    this.sw = new Float32Array(ns);
    this.maxH = 0;
    for (let i = 0; i < ns; i++) {
      const e = Math.min(along[i], total - along[i]) / Math.max(1, taper);
      const tk = e >= 1 ? 1 : e * e * (3 - 2 * e);
      const H = Math.min(DF.waveMax, Math.max(DF.waveMin, hs[i] * DF.waveK)) * Math.max(0.02, tk);
      const ul = Math.sqrt(us[i] * us[i] + ws[i] * ws[i]) || 1;
      this.sx[i] = xs[i];
      this.sz[i] = zs[i];
      this.sy[i] = ys[i] + 0.35;
      this.sh[i] = H;
      this.su[i] = us[i] / ul;
      this.sw[i] = ws[i] / ul;
      if (H > this.maxH) {
        this.maxH = H;
        this.cx = xs[i];
        this.cz = zs[i];
      }
    }
    this.ns = ns;
    this.lengthM = total;
    try {
      this.makeMesh();
      this.makeColliders();
    } catch (err) {
      reportError('[deepfreeze] ice wave build failed', err);
      this.clear();
      return false;
    }
    this.waveId = waveId;
    this.state = 'frozen';
    this.damageSum = 0;
    this.crackT = 0;
    this.creakT = 2;
    WAVE_UNIFORMS.uSeam.value.set(0, 0, 0, 0);
    return true;
  }

  /** World point (LOCAL) of profile vertex j at station i. */
  private point(i: number, j: number, out: THREE.Vector3, inset = 0, nx = 0, ny = 0): THREE.Vector3 {
    const o = this.ctx.origin.offset;
    const H = this.sh[i];
    const s = PS[j] * H + nx * inset;
    const y = PY[j] * H + ny * inset;
    return out.set(this.sx[i] - o.x + this.su[i] * s, this.sy[i] + y, this.sz[i] - o.z + this.sw[i] * s);
  }

  private makeMesh(): void {
    const ns = this.ns;
    const pos = new Float32Array(ns * PM * 3);
    const col = new Float32Array(ns * PM * 3);
    const thin = new Float32Array(ns * PM);
    for (let i = 0; i < ns; i++) {
      for (let j = 0; j < PM; j++) {
        const k = i * PM + j;
        this.point(i, j, _v);
        pos[k * 3] = _v.x;
        pos[k * 3 + 1] = _v.y;
        pos[k * 3 + 2] = _v.z;
        const c = COL[j];
        const n = 0.94 + 0.06 * Math.sin(i * 0.7 + j);
        col[k * 3] = c[0] * n;
        col[k * 3 + 1] = c[1] * n;
        col[k * 3 + 2] = c[2] * n;
        thin[k] = THIN[j];
      }
    }
    const idx: number[] = [];
    for (let i = 0; i < ns - 1; i++) {
      for (let j = 0; j < PM - 1; j++) {
        const a = i * PM + j, b = a + 1, c = a + PM, d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aThin', new THREE.BufferAttribute(thin, 1));
    g.setIndex(idx);
    g.computeVertexNormals();
    g.computeBoundingSphere();
    this.geo = g;
    const m = new THREE.Mesh(g, this.material);
    m.name = 'deepfreeze.wave';
    m.castShadow = !this.ctx.quality.isMobile;
    m.receiveShadow = true;
    m.userData.owner = 'deepfreeze';
    this.mesh = m;
    this.ctx.engine.scene.add(m);
  }

  private makeColliders(): void {
    const per = Math.max(2, Math.round(DF.waveColStep / Math.max(3, DF.waveStep)));
    for (let a = 0; a < this.ns - 1; a += per) {
      const b = Math.min(this.ns - 1, a + per);
      if (this.sh[a] < 2.5 && this.sh[b] < 2.5) continue;
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const i of [a, b]) {
        for (const j of [0, 9, 18]) {
          const H = this.sh[i];
          const x = this.sx[i] + this.su[i] * PS[j] * H, z = this.sz[i] + this.sw[i] * PS[j] * H;
          minX = Math.min(minX, x);
          maxX = Math.max(maxX, x);
          minZ = Math.min(minZ, z);
          maxZ = Math.max(maxZ, z);
        }
        minY = Math.min(minY, this.sy[i] - 3);
        maxY = Math.max(maxY, this.sy[i] + this.sh[i] * 1.05 + 1);
      }
      const id = this.ctx.colliders.addStatic('deepfreeze.wave', { minX: minX - 4, minY, minZ: minZ - 4, maxX: maxX + 4, maxY, maxZ: maxZ + 4 }, () => this.buildStrip(a, b));
      this.streams.push(id);
    }
  }

  private buildStrip(a: number, b: number): RAPIER_T.Collider[] {
    const out: RAPIER_T.Collider[] = [];
    const world = this.ctx.physics.world;
    const grp = groups(G.WORLD, G.ALL);
    const pts = new Float32Array(24);
    for (const [p, q] of EDGES) {
      let k = 0;
      for (const i of [a, b]) {
        const H = this.sh[i];
        const ds = (PS[q] - PS[p]) * H, dy = (PY[q] - PY[p]) * H;
        const L = Math.sqrt(ds * ds + dy * dy) || 1;
        const nx = dy / L, ny = -ds / L; // inward (the profile runs clockwise)
        const t = Math.min(2.6, 0.06 * H + 0.6);
        for (const j of [p, q]) {
          for (const ins of [0, t]) {
            this.point(i, j, _v, ins, nx, ny);
            pts[k++] = _v.x;
            pts[k++] = _v.y;
            pts[k++] = _v.z;
          }
        }
      }
      try {
        const desc = RAPIER.ColliderDesc.convexHull(pts);
        if (!desc) continue;
        desc.setCollisionGroups(grp).setFriction(0.25);
        const c = world.createCollider(desc);
        this.ctx.physics.tag(c, { kind: 'ground', material: 'snow' });
        out.push(c);
      } catch {
        /* a degenerate slab (taper end): skip */
      }
    }
    return out;
  }

  /** Distance (m) from a LOCAL point to the wave's crest line (horizontal), Infinity when none. */
  distTo(x: number, z: number): number {
    if (this.state !== 'frozen' && this.state !== 'cracking') return Infinity;
    const o = this.ctx.origin.offset;
    const ax = x + o.x, az = z + o.z;
    let bd = Infinity;
    for (let i = 0; i < this.ns; i += 2) {
      const d = (this.sx[i] - ax) ** 2 + (this.sz[i] - az) ** 2;
      if (d < bd) bd = d;
    }
    return Math.sqrt(bd);
  }

  /** A D01 hit near the wave: accumulate; enough breaks it (true = start the release). */
  hit(x: number, z: number, amount: number): boolean {
    if (this.state !== 'frozen') return false;
    if (this.distTo(x, z) > this.maxH * 1.6 + 10) return false;
    this.damageSum += amount;
    return this.damageSum >= DF.waveBreak;
  }

  /** The seam races along: cracks, groans; after `seconds` the wave lets go (update returns 'release'). */
  startCrack(seconds = 1.6): void {
    if (this.state !== 'frozen') return;
    this.state = 'cracking';
    this.crackT = seconds;
    const o = this.ctx.origin.offset;
    WAVE_UNIFORMS.uSeam.value.set(0, this.sy[this.ns >> 1] + this.maxH * 0.55, 0, 0.01);
    for (let k = 0; k < 6; k++) {
      const i = Math.floor(rr(0, this.ns - 1));
      _v.set(this.sx[i] - o.x, this.sy[i] + this.sh[i] * 0.6, this.sz[i] - o.z);
      crack(this.ctx, _v, 1.4);
    }
    _v.set(this.cx - o.x, this.sy[0] + this.maxH * 0.5, this.cz - o.z);
    creakSound(this.ctx, _v);
  }

  /** Per frame. Returns 'release' the frame the crack completes. */
  update(dt: number, camX: number, camZ: number): 'release' | null {
    if (this.state === 'frozen') {
      // creaks near you now and then
      this.creakT -= dt;
      if (this.creakT <= 0) {
        this.creakT = rr(5, 11);
        const d = this.distTo(camX, camZ);
        if (d < 600) {
          const o = this.ctx.origin.offset;
          _v.set(this.cx - o.x, this.sy[0] + this.maxH * 0.5, this.cz - o.z);
          creakSound(this.ctx, _v);
        }
      }
      return null;
    }
    if (this.state !== 'cracking') return null;
    this.crackT -= dt;
    const u = WAVE_UNIFORMS.uSeam.value;
    u.w = Math.min(1, u.w + dt * 1.2);
    if (Math.random() < dt * 6) {
      const o = this.ctx.origin.offset;
      const i = Math.floor(rr(0, this.ns - 1));
      _v.set(this.sx[i] - o.x, this.sy[i] + this.sh[i] * 0.5, this.sz[i] - o.z);
      crackles(this.ctx, _v, 4, 0.4);
    }
    if (this.crackT <= 0) return 'release';
    return null;
  }

  /** The ice lets go: the mesh bursts into chunks along the crest + spray, colliders go. */
  shatter(): void {
    const o = this.ctx.origin.offset;
    const stride = Math.max(1, Math.floor(this.ns / 40));
    for (let i = 0; i < this.ns; i += stride) {
      const H = this.sh[i];
      if (H < 3) continue;
      const x = this.sx[i] - o.x + this.su[i] * 0.5 * H, z = this.sz[i] - o.z + this.sw[i] * 0.5 * H;
      this.chunks.burst(x, this.sy[i] + H * 0.6, z, H * 0.35, 8, this.su[i] * 14, -2, this.sw[i] * 14, this.sy[i], 2.2);
      if (i % (stride * 3) === 0) {
        _v.set(x, this.sy[i] + 1, z);
        _vel.set(this.su[i] * 10, 25, this.sw[i] * 10);
        try {
          this.ctx.fx.splash?.({ position: _v.clone(), velocity: _vel.clone(), size: Math.min(30, H * 0.6) });
        } catch {
          /* optional */
        }
      }
    }
    _v.set(this.cx - o.x, this.sy[0] + this.maxH * 0.5, this.cz - o.z);
    crack(this.ctx, _v, 2);
    this.clear();
    this.state = 'gone';
  }

  /** ABSOLUTE station positions for status (count). */
  get stations(): number {
    return this.ns;
  }

  clear(): void {
    for (const id of this.streams) this.ctx.colliders.remove(id);
    this.streams.length = 0;
    if (this.mesh) {
      this.mesh.removeFromParent();
      this.mesh = null;
    }
    this.geo?.dispose();
    this.geo = null;
    this.ns = 0;
    this.waveId = -1;
    this.state = 'none';
    WAVE_UNIFORMS.uSeam.value.set(0, 0, 0, 0);
  }

  dispose(): void {
    this.clear();
  }
}
