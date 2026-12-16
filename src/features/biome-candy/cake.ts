import * as THREE from 'three';
import { CONFIG } from '../../config';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { CAKE_CELL, cakeSite, cakeWobble, plainLevel, tierR, tierTop, type CakeSite } from '../../terrain/candy/kit';
import { noiseFor } from '../../terrain/gen/noise';
import { Acc, lathe, lin } from '../../terrain/models/candyGeo';
import { CC } from './config';
import { candyAt } from './soda';
import type { CandySound } from './sound';

/**
 * B18 · cake collapse. Blasts at the foot of a cake mountain (within its bottom tier's wall band, below the first
 * ledge + 40 m) fill a squish meter (Σ blast reach); past `CC.cakeSquish` (or `cake collapse`) the cake goes like a
 * dropped cake: the bottom tier squishes (scales down, bulges), the tiers above slump and slide off one another toward
 * the blow (3–5 scripted tier pieces: slide + tilt + drop, staggered top first), crushing what they run over (D01),
 * then sink into the new ground: W06 cuts it 0.4 s in — a `flatten` stump at 42 % of the height and two frosting
 * mounds (`slide: 1` = the packed-white deposit look) where the tiers came to rest, and E05 releases a frosting
 * avalanche (`kind: 'snow'`) off the slumped side into the valley. Collapsed cakes stay collapsed until a world
 * restore (W06 heals the terrain). Pieces: one Mesh per tier (a sponge-and-cream lathe), a `noOriginShift` group at
 * the origin, poses ABSOLUTE → LOCAL every frame.
 */

const SPONGES = [0xf0d090, 0x9a6040, 0xffa0b8, 0xf8e0a0, 0xd8a878];
const ICINGS = [0xfff4fa, 0xffc8e0, 0xc8f4e0, 0xe0d0ff, 0xfff0b0, 0xc8e8ff];
const _p = new THREE.Vector3();
const _a = new THREE.Vector3();

interface Piece {
  mesh: THREE.Mesh;
  k: number;
  /** Start delay (s), slide distance (m), drop (m), max tilt (rad). */
  delay: number;
  dist: number;
  drop: number;
  tilt: number;
  /** ABSOLUTE base centre at rest. */
  ax: number;
  az: number;
  y0: number;
  crushT: number;
  r: number;
}

interface Collapse {
  site: CakeSite;
  dx: number;
  dz: number;
  t: number;
  pieces: Piece[];
  cut: boolean;
  slid: boolean;
}

export class CakeCollapse {
  readonly group = new THREE.Group();
  private readonly mat: THREE.MeshStandardMaterial;
  private meter = new Map<string, number>();
  readonly collapsed = new Set<string>();
  private active: Collapse[] = [];
  private holdT = 0;
  stats = { collapses: 0, pieces: 0 };

  constructor(
    private ctx: GameContext,
    private sound: CandySound,
  ) {
    this.group.name = 'candy.cakePieces';
    this.group.userData.owner = 'candy';
    this.group.userData.noOriginShift = true;
    this.mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0 });
    this.mat.name = 'candy.cakePiece';
  }

  get material(): THREE.Material {
    return this.mat;
  }

  /** A blast (LOCAL centre, reach m): fills the squish meter of a cake whose foot it hits. True = it collapsed. */
  onBlast(pos: THREE.Vector3, radius: number): boolean {
    const o = this.ctx.origin.offset;
    const ax = pos.x + o.x;
    const az = pos.z + o.z;
    const s = this.cakeAtFoot(ax, az, pos.y, radius);
    if (!s) return false;
    const key = `${s.i},${s.j}`;
    const v = (this.meter.get(key) ?? 0) + radius;
    this.meter.set(key, v);
    if (v < CC.cakeSquish) {
      // it jiggles and dents: a cream puff from the wall
      this.ctx.fx.dust(_p.copy(pos), 1 + radius / 20, 0xfff4fa);
      return false;
    }
    this.meter.delete(key);
    this.collapse(s, ax - s.ax, az - s.az);
    return true;
  }

  /** The intact sugarlands cake whose bottom-tier wall band holds this ABSOLUTE point (y LOCAL = absolute). */
  private cakeAtFoot(ax: number, az: number, y: number, radius: number): CakeSite | null {
    const seed = CONFIG.game.seed;
    const ci = Math.floor(ax / CAKE_CELL);
    const cj = Math.floor(az / CAKE_CELL);
    const n = noiseFor(seed);
    for (let dj = -1; dj <= 1; dj++) {
      for (let di = -1; di <= 1; di++) {
        const s = cakeSite(seed, ci + di, cj + dj);
        if (!s || this.collapsed.has(`${s.i},${s.j}`)) continue;
        const dx = ax - s.ax;
        const dz = az - s.az;
        const d = Math.sqrt(dx * dx + dz * dz);
        const u = d / (s.R * cakeWobble(s, Math.atan2(dz, dx)));
        if (u < 0.78 - radius / s.R || u > 1.3 + radius / s.R) continue;
        const plain = plainLevel(n, s.ax, s.az);
        if (y > plain + tierTop(s, 0) + 40 + radius) continue;
        if (!candyAt(s.ax, s.az)) continue;
        return s;
      }
    }
    return null;
  }

  /** The nearest intact sugarlands cake to an ABSOLUTE point within maxR (commands). */
  nearest(ax: number, az: number, maxR = 16000): CakeSite | null {
    const seed = CONFIG.game.seed;
    const ci = Math.floor(ax / CAKE_CELL);
    const cj = Math.floor(az / CAKE_CELL);
    const rings = Math.ceil(maxR / CAKE_CELL);
    let best: CakeSite | null = null;
    let bd = maxR;
    for (let j = cj - rings; j <= cj + rings; j++) {
      for (let i = ci - rings; i <= ci + rings; i++) {
        const s = cakeSite(seed, i, j);
        if (!s || this.collapsed.has(`${s.i},${s.j}`)) continue;
        const d = len2(s.ax - ax, s.az - az);
        if (d < bd && candyAt(s.ax, s.az)) {
          bd = d;
          best = s;
        }
      }
    }
    return best;
  }

  /** Collapse a cake toward (dx, dz) (the side the blow came from; any length). Returns a line for the log. */
  collapse(s: CakeSite, dx: number, dz: number): string {
    const key = `${s.i},${s.j}`;
    if (this.collapsed.has(key)) return 'error: that cake has already collapsed (world restore brings it back)';
    this.collapsed.add(key);
    this.stats.collapses++;
    let l = Math.sqrt(dx * dx + dz * dz);
    if (l < 1) {
      dx = 1;
      dz = 0;
      l = 1;
    }
    dx /= l;
    dz /= l;
    const plain = plainLevel(noiseFor(CONFIG.game.seed), s.ax, s.az);
    const C: Collapse = { site: s, dx, dz, t: 0, pieces: [], cut: false, slid: false };
    // the pieces: every tier (bottom = the squish), the upper ones slide, tilt and drop; top first
    for (let k = 0; k < s.n; k++) {
      const r = tierR(s, k);
      const y0 = plain + (k > 0 ? tierTop(s, k - 1) : 0);
      const h = tierTop(s, k) - (k > 0 ? tierTop(s, k - 1) : 0);
      const geo = this.tierGeometry(s, k, r, h);
      const mesh = new THREE.Mesh(geo, this.mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.owner = 'candy';
      this.group.add(mesh);
      const up = k / Math.max(1, s.n - 1);
      C.pieces.push({
        mesh,
        k,
        delay: k === 0 ? 0 : 0.15 + (1 - up) * 0.5,
        dist: k === 0 ? 0 : s.R * (0.45 + 0.55 * up),
        drop: k === 0 ? 0 : (y0 - plain) * (0.75 + 0.15 * up),
        tilt: k === 0 ? 0 : 0.18 + 0.22 * up,
        ax: s.ax,
        az: s.az,
        y0,
        crushT: 0,
        r,
      });
      this.stats.pieces++;
    }
    this.active.push(C);
    // the show: cream dust round the foot, the boom, slow-mo when close, a director moment
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    for (let k = 0; k < 10; k++) {
      const a = (k / 10) * Math.PI * 2;
      _p.set(s.ax + Math.cos(a) * s.R * 0.98 - o.x, plain + 6, s.az + Math.sin(a) * s.R * 0.98 - o.z);
      ctx.fx.dust(_p, 4, k % 2 ? 0xfff4fa : 0xffc8e0);
    }
    const cam = ctx.engine.camera.position;
    const d = len2(s.ax - o.x - cam.x, s.az - o.z - cam.z);
    this.sound.slump(d);
    if (d < 4000) {
      ctx.cameraRig.shake(0.7 * (1 - d / 4000), 2.5);
      ctx.game.holdTimeScale('candy.cake', 0.45);
      this.holdT = 1.8;
    }
    ctx.events.emit('bigMoment', { kind: 'cakeCollapse', position: new THREE.Vector3(s.ax - o.x, plain + s.H * 0.5, s.az - o.z), score: 1, radius: s.R });
    return `🎂💥 ${s.great ? 'the Great Layer Cake' : `the ${s.n}-tier cake`} collapses: the bottom tier squishes, ${s.n - 1} tiers slide off toward the blow, a frosting avalanche rolls into the valley`;
  }

  /** A tier of sponge with cream / jam fillings, icing on top dripping over the edge (local: base at y = 0). */
  private tierGeometry(s: CakeSite, k: number, r: number, h: number): THREE.BufferGeometry {
    const acc = new Acc();
    const sponge = lin(SPONGES[(k + 1 + s.i * 3 + s.j) % SPONGES.length]);
    const cream = lin(0xfff4fa);
    const jam = lin(0xe8507a);
    const icing = lin(ICINGS[(k + s.j) % ICINGS.length]);
    const lip = Math.min(6, h * 0.05);
    const drip = (a01: number) => 0.12 + 0.18 * (0.5 + 0.5 * Math.sin(a01 * 37 + k)) * (0.5 + 0.5 * Math.sin(a01 * 91 + 2.1 * k));
    lathe(acc, [r * 0.98, -2, r, 0, r * 1.01, h * 0.5, r, h * 0.96, r * 1.015, h, r * 0.98, h + lip, r * 0.5, h + lip * 1.2, 0, h + lip * 1.3], 48, (y01, a01) => {
      const y = y01 * (h + lip * 1.3);
      if (y > h * (1 - drip(a01))) return icing;
      const band = ((y / h) * 3) % 1;
      if (band > 0.47 && band < 0.58) return cream;
      if (band >= 0.58 && band < 0.64) return jam;
      return sponge;
    });
    return acc.geometry();
  }

  update(dt: number, realDt: number): void {
    if (this.holdT > 0) {
      this.holdT -= realDt;
      if (this.holdT <= 0) this.ctx.game.holdTimeScale('candy.cake', null);
    }
    if (!this.active.length) return;
    const ctx = this.ctx;
    const o = ctx.origin.offset;
    for (let ci = this.active.length - 1; ci >= 0; ci--) {
      const C = this.active[ci];
      C.t += dt;
      const s = C.site;
      const plain = C.pieces[0].y0;
      // W06: the new ground, cut while the pieces still cover the old one (tiles regenerate in ~0.5 s)
      if (!C.cut && C.t > 0.4) {
        C.cut = true;
        const T = ctx.terrain;
        try {
          T?.addModifier?.({ kind: 'flatten', ax: s.ax - C.dx * s.R * 0.12, az: s.az - C.dz * s.R * 0.12, r: tierR(s, 1) * 0.92, depth: 0, level: plain + s.H * 0.42, source: 'candy.cake' });
          T?.addModifier?.({ kind: 'mound', ax: s.ax + C.dx * s.R * 1.18, az: s.az + C.dz * s.R * 1.18, r: s.R * 0.78, depth: s.H * 0.3, slide: 1, source: 'candy.cake' });
          T?.addModifier?.({ kind: 'mound', ax: s.ax + C.dx * s.R * 1.95, az: s.az + C.dz * s.R * 1.95, r: s.R * 0.5, depth: s.H * 0.1, slide: 1, source: 'candy.cake' });
        } catch {
          /* optional */
        }
      }
      // E05: the frosting avalanche off the slumped side
      if (!C.slid && C.t > 1.4) {
        C.slid = true;
        try {
          ctx.features.slides?.start({ ax: s.ax + C.dx * s.R * 1.0, az: s.az + C.dz * s.R * 1.0, kind: 'snow', width: s.R * 0.9, radius: s.R * 0.5, snap: 400, source: 'candy.cake' });
        } catch {
          /* optional */
        }
      }
      let alive = 0;
      for (const P of C.pieces) {
        const m = P.mesh;
        if (!m.parent) continue;
        const t = C.t - P.delay;
        const T = 5.5;
        let ox = 0;
        let oz = 0;
        let y = P.y0;
        let tilt = 0;
        let sxz = 1;
        let sy = 1;
        let sink = 0;
        if (P.k === 0) {
          // the bottom tier squishes and bulges
          const q = Math.min(1, Math.max(0, C.t / 1.6));
          const e = q * q * (3 - 2 * q);
          sy = 1 - 0.55 * e;
          sxz = 1 + 0.12 * e;
        } else if (t > 0) {
          const q = Math.min(1, t / T);
          const e = q * q * (3 - 2 * q);
          const sl = P.dist * (q < 0.5 ? 2 * q * q : 1 - 2 * (1 - q) * (1 - q));
          ox = C.dx * sl;
          oz = C.dz * sl;
          y = P.y0 - P.drop * e;
          tilt = P.tilt * Math.sin(Math.min(1, q * 1.3) * Math.PI * 0.85);
          sy = 1 - 0.25 * e;
          sxz = 1 + 0.08 * e;
          // crush along the path (D01, every 0.4 s while it moves)
          if (q < 1 && (P.crushT -= dt) <= 0) {
            P.crushT = 0.4;
            _a.set(P.ax + ox - o.x, y + 4, P.az + oz - o.z);
            ctx.damage?.apply({ position: _a.clone(), radius: Math.min(160, P.r * 0.7), impulse: 14, kind: 'impact', source: 'candy.cake', falloff: 'smooth' });
            ctx.fx.dust(_a, 3, ICINGS[P.k % ICINGS.length]);
          }
        }
        // after the slide, everything sinks into the new ground
        if (C.t > 7.5) sink = (C.t - 7.5) * 12;
        if (sink > P.y0 - plain + 200) {
          m.removeFromParent();
          m.geometry.dispose();
          continue;
        }
        alive++;
        m.position.set(P.ax + ox - o.x, y - sink, P.az + oz - o.z);
        m.scale.set(sxz, sy, sxz);
        // tilt about the horizontal axis across the slide direction (the top leans toward the blow)
        m.rotation.set(0, 0, 0);
        if (tilt) m.rotateOnWorldAxis(_p.set(C.dz, 0, -C.dx), tilt);
      }
      if (!alive) this.active.splice(ci, 1);
    }
  }

  /** World restore: every cake stands again (W06 heals the ground). */
  restore(): void {
    this.collapsed.clear();
    this.meter.clear();
    for (const C of this.active) for (const P of C.pieces) {
      P.mesh.removeFromParent();
      P.mesh.geometry.dispose();
    }
    this.active.length = 0;
  }

  dispose(): void {
    this.restore();
    if (this.holdT > 0) this.ctx.game.holdTimeScale('candy.cake', null);
    this.group.removeFromParent();
    this.mat.dispose();
  }
}
