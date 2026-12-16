import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { warmMaterials } from '../../core/warm';

/**
 * B25 · live electric arcs: the permanent arcs of the anvil gates, the tesla zaps and the chain arcs, ALL in one
 * dynamic mesh (one draw call, 0 when nothing is alive). Each arc is a jagged polyline between two LOCAL points,
 * re-jittered ~16×/s (it crawls), drawn as two camera-facing ribbons: a white-hot core and a 4× wider faint halo,
 * HDR vertex colours (bloom catches them), additive, no fog (light in the storm haze). A pixel-width floor keeps far
 * arcs visible. Endpoints are re-set by their owners every frame (floating-origin safe: nothing world-space is kept
 * here between frames except the live endpoints, shifted on `originShift`).
 */

export const ARC_SLOTS = 16;
const PTS = 25; // points per arc (24 segments)
const VPA = PTS * 4; // core strip (2 / point) + halo strip (2 / point)
const IPA = (PTS - 1) * 12;

interface Arc {
  alive: boolean;
  a: THREE.Vector3;
  b: THREE.Vector3;
  /** Remaining life (s), Infinity = until killed. */
  life: number;
  life0: number;
  width: number;
  jag: number;
  color: THREE.Color;
  /** Per-point random offsets (re-rolled at the crawl rate). */
  off: Float32Array;
  crawl: number;
  /** Brightness envelope (flicker). */
  amp: number;
  /** Fewer points on low quality (½ segments). */
  owner: string;
}

const _d = new THREE.Vector3();
const _u = new THREE.Vector3();
const _v = new THREE.Vector3();
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _t = new THREE.Vector3();
const _s = new THREE.Vector3();
const _c = new THREE.Vector3();

export class ArcMesh {
  readonly mesh: THREE.Mesh;
  private pos: Float32Array;
  private col: Float32Array;
  private arcs: Arc[] = [];
  private posAttr: THREE.BufferAttribute;
  private colAttr: THREE.BufferAttribute;
  private low = false;
  private time = 0;

  constructor() {
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(ARC_SLOTS * VPA * 3);
    this.col = new Float32Array(ARC_SLOTS * VPA * 3);
    this.posAttr = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.posAttr);
    g.setAttribute('color', this.colAttr);
    const idx = new Uint16Array(ARC_SLOTS * IPA);
    let k = 0;
    for (let s = 0; s < ARC_SLOTS; s++) {
      const v0 = s * VPA;
      for (let strip = 0; strip < 2; strip++) {
        const b = v0 + strip * PTS * 2;
        for (let i = 0; i < PTS - 1; i++) {
          const a0 = b + i * 2;
          idx[k++] = a0;
          idx[k++] = a0 + 1;
          idx[k++] = a0 + 2;
          idx[k++] = a0 + 1;
          idx[k++] = a0 + 3;
          idx[k++] = a0 + 2;
        }
      }
    }
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.setDrawRange(0, 0);
    const mat = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, side: THREE.DoubleSide });
    this.mesh = new THREE.Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 8;
    this.mesh.userData.noOriginShift = true; // vertices are rebuilt from the live endpoints every frame
    this.mesh.userData.owner = 'biomeStorm';
    for (let i = 0; i < ARC_SLOTS; i++) {
      this.arcs.push({ alive: false, a: new THREE.Vector3(), b: new THREE.Vector3(), life: 0, life0: 1, width: 1, jag: 0.1, color: new THREE.Color(), off: new Float32Array(PTS * 2), crawl: 0, amp: 1, owner: '' });
    }
  }

  warm(ctx: GameContext): void {
    warmMaterials(ctx, [{ material: this.mesh.material as THREE.Material, geometry: this.mesh.geometry }]);
  }

  setQuality(low: boolean): void {
    this.low = low;
  }

  get alive(): number {
    let n = 0;
    for (const a of this.arcs) if (a.alive) n++;
    return n;
  }

  /**
   * A new arc a → b (LOCAL). life (s, Infinity = until kill), core width (m), jag = sideways wander × length, colour
   * (HDR). Returns the slot or −1 (all busy: the oldest timed arc is reused for timed arcs).
   */
  fire(a: THREE.Vector3, b: THREE.Vector3, life: number, width: number, color: THREE.Color, jag = 0.12, owner = ''): number {
    let slot = -1;
    for (let i = 0; i < ARC_SLOTS; i++) if (!this.arcs[i].alive) {
      slot = i;
      break;
    }
    if (slot < 0 && Number.isFinite(life)) {
      let least = Infinity;
      for (let i = 0; i < ARC_SLOTS; i++) {
        const A = this.arcs[i];
        if (Number.isFinite(A.life) && A.life < least) {
          least = A.life;
          slot = i;
        }
      }
    }
    if (slot < 0) return -1;
    const A = this.arcs[slot];
    A.alive = true;
    A.a.copy(a);
    A.b.copy(b);
    A.life = life;
    A.life0 = Number.isFinite(life) ? Math.max(0.05, life) : 1;
    A.width = width;
    A.jag = jag;
    A.color.copy(color);
    A.crawl = 0;
    A.owner = owner;
    this.reroll(A);
    return slot;
  }

  /** Move a live arc's ends (LOCAL). */
  setEnds(slot: number, a: THREE.Vector3, b: THREE.Vector3): void {
    const A = this.arcs[slot];
    if (!A?.alive) return;
    A.a.copy(a);
    A.b.copy(b);
  }

  isAlive(slot: number): boolean {
    return slot >= 0 && !!this.arcs[slot]?.alive;
  }

  kill(slot: number): void {
    const A = this.arcs[slot];
    if (A) A.alive = false;
  }

  killOwner(owner: string): void {
    for (const A of this.arcs) if (A.owner === owner) A.alive = false;
  }

  clear(): void {
    for (const A of this.arcs) A.alive = false;
    this.mesh.geometry.setDrawRange(0, 0);
  }

  shift(dx: number, dz: number): void {
    for (const A of this.arcs) {
      if (!A.alive) continue;
      A.a.x -= dx;
      A.a.z -= dz;
      A.b.x -= dx;
      A.b.z -= dz;
    }
  }

  private reroll(A: Arc): void {
    // midpoint-displacement-ish: smooth random walk pinned at both ends
    let x = 0;
    let y = 0;
    const o = A.off;
    for (let i = 0; i < PTS; i++) {
      x += (Math.random() - 0.5) * 0.55;
      y += (Math.random() - 0.5) * 0.55;
      o[i * 2] = x;
      o[i * 2 + 1] = y;
    }
    // remove the drift so the far end lands on b
    const ex = o[(PTS - 1) * 2];
    const ey = o[(PTS - 1) * 2 + 1];
    for (let i = 0; i < PTS; i++) {
      const t = i / (PTS - 1);
      o[i * 2] -= ex * t;
      o[i * 2 + 1] -= ey * t;
    }
    A.amp = 0.75 + Math.random() * 0.5;
  }

  /** Per frame (real or game dt), with the camera: age arcs, crawl, rebuild the ribbons. */
  update(dt: number, cam: THREE.Camera): void {
    this.time += dt;
    const camPos = cam.position;
    let n = 0;
    const step = this.low ? 2 : 1;
    for (let s = 0; s < ARC_SLOTS; s++) {
      const A = this.arcs[s];
      if (!A.alive) continue;
      if (Number.isFinite(A.life)) {
        A.life -= dt;
        if (A.life <= 0) {
          A.alive = false;
          continue;
        }
      }
      A.crawl -= dt;
      if (A.crawl <= 0) {
        A.crawl = 0.05 + Math.random() * 0.05;
        this.reroll(A);
      }
      // envelope: timed arcs flare in and fade out; persistent ones flicker
      const age = A.life0 - A.life;
      const env = Number.isFinite(A.life) ? Math.min(1, age / 0.06) * Math.min(1, A.life / (A.life0 * 0.5 + 0.01)) : 0.65 + 0.35 * Math.sin(this.time * 31 + s * 1.7) * Math.sin(this.time * 13 + s);
      const k = Math.max(0, env * A.amp);
      _d.subVectors(A.b, A.a);
      const L = _d.length();
      if (L < 0.01) continue;
      _d.divideScalar(L);
      // perpendicular frame for the jag
      _u.set(0, 1, 0);
      if (Math.abs(_d.y) > 0.9) _u.set(1, 0, 0);
      _u.cross(_d).normalize();
      _v.crossVectors(_d, _u);
      const J = A.jag * L;
      const base = n * VPA;
      for (let strip = 0; strip < 2; strip++) {
        const wMul = strip === 0 ? 1 : 4.5;
        const cMul = strip === 0 ? 1 : 0.22;
        for (let i = 0; i < PTS; i++) {
          const ii = Math.min(PTS - 1, Math.floor(i / step) * step);
          const t = ii / (PTS - 1);
          const taper = Math.sin(Math.PI * Math.min(1, Math.max(0, t)));
          const jx = A.off[ii * 2] * J * (0.25 + 0.75 * taper);
          const jy = A.off[ii * 2 + 1] * J * (0.25 + 0.75 * taper);
          _p.copy(A.a).addScaledVector(_d, L * t).addScaledVector(_u, jx).addScaledVector(_v, jy);
          // tangent from the neighbours
          const i0 = Math.max(0, ii - step);
          const i1 = Math.min(PTS - 1, ii + step);
          _q.copy(A.a).addScaledVector(_d, (L * i1) / (PTS - 1)).addScaledVector(_u, A.off[i1 * 2] * J).addScaledVector(_v, A.off[i1 * 2 + 1] * J);
          _t.copy(A.a).addScaledVector(_d, (L * i0) / (PTS - 1)).addScaledVector(_u, A.off[i0 * 2] * J).addScaledVector(_v, A.off[i0 * 2 + 1] * J);
          _t.subVectors(_q, _t);
          _c.subVectors(camPos, _p);
          const dist = _c.length();
          _s.crossVectors(_t, _c);
          const sl = _s.length();
          if (sl < 1e-6) _s.copy(_u);
          else _s.divideScalar(sl);
          const w = Math.max(A.width * (0.55 + 0.45 * taper), dist * 0.0016) * wMul * 0.5;
          const vi = (base + strip * PTS * 2 + i * 2) * 3;
          this.pos[vi] = _p.x + _s.x * w;
          this.pos[vi + 1] = _p.y + _s.y * w;
          this.pos[vi + 2] = _p.z + _s.z * w;
          this.pos[vi + 3] = _p.x - _s.x * w;
          this.pos[vi + 4] = _p.y - _s.y * w;
          this.pos[vi + 5] = _p.z - _s.z * w;
          const kk = k * cMul * (0.6 + 0.4 * taper);
          const r = A.color.r * kk;
          const g = A.color.g * kk;
          const b = A.color.b * kk;
          this.col[vi] = r;
          this.col[vi + 1] = g;
          this.col[vi + 2] = b;
          this.col[vi + 3] = r;
          this.col[vi + 4] = g;
          this.col[vi + 5] = b;
        }
      }
      n++;
    }
    const g = this.mesh.geometry;
    g.setDrawRange(0, n * IPA);
    if (n > 0) {
      this.posAttr.needsUpdate = true;
      this.colAttr.needsUpdate = true;
    }
    this.mesh.visible = n > 0;
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}
