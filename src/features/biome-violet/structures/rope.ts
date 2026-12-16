import * as THREE from 'three';
import type RAPIER_T from '@dimforge/rapier3d-compat';
import { G, RAPIER, groups } from '../../../core/Physics';
import type { GameContext } from '../../../game/contracts';
import type { DamageHit, DestructibleHandle } from '../../damage/types';

/**
 * B14-b · VERLET ROPE BRIDGE (the B06 jungle bridge will reuse this file). Two deck ropes (left / right) of N + 1
 * nodes each, tension-only (a slack rope buckles, it never pushes), cross-linked by the planks (rigid links + shear
 * diagonals) and pinned at both platforms. Whoever stands on it is a LOAD: the nearest nodes take the car's / the
 * walker's mass (heavier nodes win the constraint solve → the bridge dips into a V under a car and bobs under each
 * step). Cut a rope (a bullet within ~1.2 m of it, a blast, a crash) and that side lets go: one rope cut = the deck
 * flips and hangs from the other one, both cut = the two halves swing down and slap against the trunks. Planks in a
 * blast are blown out (their cross links go). The deck colliders (one cuboid per 2 segments, parentless, G.WORLD) are
 * moved every fixed step from the nodes, so cars drive across, sag with it and fall when it goes.
 *
 * Coordinates: nodes LOCAL (shift them on `originShift`, `shift()`); parentless colliders are shifted by core.
 * Render: the owner's InstancedMesh (unit box, glow material, instance colours): this bridge writes its own range.
 */

export interface RopeBridgeOpts {
  /** LOCAL deck-rope ends: left / right at end A, left / right at end B. */
  aL: THREE.Vector3;
  aR: THREE.Vector3;
  bL: THREE.Vector3;
  bR: THREE.Vector3;
  /** Segments per rope (nodes = segments + 1). */
  segments: number;
  /** Rest length × the straight span (1.02 = a gentle 9 % sag). */
  slack: number;
  /** Rope damage that cuts a segment (dp), plank links blown out within this × the blast radius. */
  ropeHp: number;
  plankBlast: number;
}

/** Instances this bridge writes per segment: 2 planks + 2 deck-rope pieces + 1 handrail piece per side on even segments + posts. */
export function bridgeInstanceCount(segments: number): number {
  const posts = 2 * (Math.floor(segments / 2) + 1);
  const rails = 2 * Math.floor(segments / 2);
  return segments * 2 + segments * 2 + posts + rails;
}

const _m = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _y = new THREE.Vector3();
const _z = new THREE.Vector3();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _c = new THREE.Color();
const _r = { x: 0, y: 0, z: 0, w: 1 };
const _t = { x: 0, y: 0, z: 0 };

const PLANK = 0xc8a06a;
const PLANK2 = 0xb48a58;
const ROPE = 0xece0c4;
const POST = 0x3a2a5a;
const NODE_MASS = 28; // kg (rope + planks per node)
const POST_H = 1.1;

export class RopeBridge {
  readonly N: number;
  readonly n: number;
  /** Node positions (LOCAL) and previous positions: rope r node i at index r·n + i. */
  readonly px: Float32Array;
  readonly py: Float32Array;
  readonly pz: Float32Array;
  private ox: Float32Array;
  private oy: Float32Array;
  private oz: Float32Array;
  /** Extra mass on a node this step (loads). */
  private load: Float32Array;
  /** 1 = pinned to its anchor. */
  private pin: Uint8Array;
  /** Anchors (LOCAL): [aLx, aLy, aLz, aRx, …, bLx…, bRx…]. */
  readonly anchor = new Float32Array(12);
  /** Rope segment state: 0 intact, 1 cut (index r·N + i). Damage accumulated per segment. */
  readonly cut: Uint8Array;
  private dmg: Float32Array;
  /** Plank cross link of node i (index i): 1 = intact. */
  readonly plank: Uint8Array;
  private rest: number;
  private width: number;
  private diag: number;
  /** Deck colliders (one per 2 segments). */
  private cols: RAPIER_T.Collider[] = [];
  private colHandles: number[] = [];
  /** D01 handle (cut by hits). */
  dmgHandle: DestructibleHandle | null = null;
  /** Render range in the owner's InstancedMesh. */
  private mesh: THREE.InstancedMesh | null = null;
  private i0 = 0;
  awake = true;
  private still = 0;
  /** Bounding rect (LOCAL x/z) for deck queries, refreshed each step. */
  private minX = 0;
  private maxX = 0;
  private minZ = 0;
  private maxZ = 0;
  private minY = 0;
  private maxY = 0;
  private wind = Math.random() * 10;
  /** Something pinned the bridge down this step (a load): extra damping. */
  private loaded = false;
  /** The span is broken somewhere (either rope cut). */
  broken = false;
  /** Total cuts (stats). */
  cuts = 0;
  /** Called when a rope segment snaps (LOCAL point). */
  onCut: ((x: number, y: number, z: number, rope: number) => void) | null = null;

  constructor(
    private ctx: GameContext,
    private o: RopeBridgeOpts,
  ) {
    const N = (this.N = Math.max(4, o.segments | 0));
    const n = (this.n = N + 1);
    this.px = new Float32Array(2 * n);
    this.py = new Float32Array(2 * n);
    this.pz = new Float32Array(2 * n);
    this.ox = new Float32Array(2 * n);
    this.oy = new Float32Array(2 * n);
    this.oz = new Float32Array(2 * n);
    this.load = new Float32Array(2 * n);
    this.pin = new Uint8Array(2 * n);
    this.cut = new Uint8Array(2 * N);
    this.dmg = new Float32Array(2 * N);
    this.plank = new Uint8Array(n).fill(1);
    this.width = o.aL.distanceTo(o.aR);
    const spanL = o.aL.distanceTo(o.bL);
    const spanR = o.aR.distanceTo(o.bR);
    this.rest = (Math.max(spanL, spanR) * o.slack) / N;
    this.diag = Math.sqrt(this.width * this.width + this.rest * this.rest);
    this.setAnchors(o.aL, o.aR, o.bL, o.bR);
    this.reset();
  }

  setAnchors(aL: THREE.Vector3, aR: THREE.Vector3, bL: THREE.Vector3, bR: THREE.Vector3): void {
    const A = this.anchor;
    A[0] = aL.x; A[1] = aL.y; A[2] = aL.z;
    A[3] = aR.x; A[4] = aR.y; A[5] = aR.z;
    A[6] = bL.x; A[7] = bL.y; A[8] = bL.z;
    A[9] = bR.x; A[10] = bR.y; A[11] = bR.z;
  }

  /** Back to the intact hanging shape (catenary-ish parabola: no settling wobble after a restore). */
  reset(): void {
    const { N, n } = this;
    const A = this.anchor;
    const sag = this.sagEstimate();
    for (let r = 0; r < 2; r++) {
      const ax = A[r * 3], ay = A[r * 3 + 1], az = A[r * 3 + 2];
      const bx = A[6 + r * 3], by = A[7 + r * 3], bz = A[8 + r * 3];
      for (let i = 0; i < n; i++) {
        const t = i / N;
        const k = r * n + i;
        this.px[k] = this.ox[k] = ax + (bx - ax) * t;
        this.py[k] = this.oy[k] = ay + (by - ay) * t - 4 * sag * t * (1 - t);
        this.pz[k] = this.oz[k] = az + (bz - az) * t;
        this.pin[k] = i === 0 || i === N ? 1 : 0;
      }
    }
    this.cut.fill(0);
    this.dmg.fill(0);
    this.plank.fill(1);
    this.broken = false;
    this.awake = true;
    this.still = 0;
    for (const c of this.cols) c.setEnabled(true);
  }

  /** Sag of a uniformly loaded slack rope with this rest length (parabola approximation). */
  sagEstimate(): number {
    const A = this.anchor;
    const span = Math.sqrt((A[6] - A[0]) ** 2 + (A[7] - A[1]) ** 2 + (A[8] - A[2]) ** 2);
    const L = this.rest * this.N;
    return span * Math.sqrt(Math.max(0, (3 * (L / Math.max(1, span) - 1)) / 8));
  }

  // ─────────────────────────────── physics ───────────────────────────────

  /**
   * Deck colliders (G.WORLD, tagged wood), created once and moved every step: per 2 segments one deck cuboid + a fence
   * panel on each side (deck → handrail: a guard rail for cars, what bullets hit when you shoot the ropes).
   */
  buildColliders(): number[] {
    const w = this.ctx.physics.world;
    const K = Math.ceil(this.N / 2);
    for (let k = 0; k < K; k++) {
      for (let j = 0; j < 3; j++) {
        const desc = (j === 0 ? RAPIER.ColliderDesc.cuboid(this.width / 2 + 0.1, 0.09, this.rest) : RAPIER.ColliderDesc.cuboid(0.06, POST_H * 0.5, this.rest))
          .setCollisionGroups(groups(G.WORLD))
          .setFriction(0.9);
        const c = w.createCollider(desc);
        this.ctx.physics.tag(c, { kind: 'building', material: 'wood', data: { violetBridge: true } });
        this.cols.push(c);
        this.colHandles.push(c.handle);
      }
    }
    this.placeColliders();
    return this.colHandles;
  }

  private placeColliders(): void {
    const { n, N } = this;
    const K = this.cols.length / 3;
    for (let k = 0; k < K; k++) {
      const i0 = 2 * k;
      const i1 = Math.min(N, i0 + 2);
      const deck = this.cols[k * 3];
      // a cut or blown-out piece drops its colliders (the deck is open there)
      const open = (this.cut[i0] && this.cut[N + i0]) || !this.plank[i0] || !this.plank[i1];
      if (open) {
        for (let j = 0; j < 3; j++) if (this.cols[k * 3 + j].isEnabled()) this.cols[k * 3 + j].setEnabled(false);
        continue;
      }
      for (let j = 0; j < 3; j++) if (!this.cols[k * 3 + j].isEnabled()) this.cols[k * 3 + j].setEnabled(true);
      const cx = (this.px[i0] + this.px[n + i0] + this.px[i1] + this.px[n + i1]) / 4;
      const cy = (this.py[i0] + this.py[n + i0] + this.py[i1] + this.py[n + i1]) / 4;
      const cz = (this.pz[i0] + this.pz[n + i0] + this.pz[i1] + this.pz[n + i1]) / 4;
      _z.set(this.px[i1] + this.px[n + i1] - this.px[i0] - this.px[n + i0], this.py[i1] + this.py[n + i1] - this.py[i0] - this.py[n + i0], this.pz[i1] + this.pz[n + i1] - this.pz[i0] - this.pz[n + i0]);
      _x.set(this.px[n + i0] + this.px[n + i1] - this.px[i0] - this.px[i1], this.py[n + i0] + this.py[n + i1] - this.py[i0] - this.py[i1], this.pz[n + i0] + this.pz[n + i1] - this.pz[i0] - this.pz[i1]);
      if (_z.lengthSq() < 1e-6 || _x.lengthSq() < 1e-6) continue;
      _z.normalize();
      _y.crossVectors(_z, _x).normalize();
      if (_y.y < 0) _y.negate();
      _x.crossVectors(_y, _z).normalize();
      _m.makeBasis(_x, _y, _z);
      _q.setFromRotationMatrix(_m);
      _r.x = _q.x;
      _r.y = _q.y;
      _r.z = _q.z;
      _r.w = _q.w;
      // the cuboid's top = the plank tops
      _t.x = cx - _y.x * 0.04;
      _t.y = cy - _y.y * 0.04;
      _t.z = cz - _y.z * 0.04;
      deck.setTranslation(_t);
      deck.setRotation(_r);
      // fence panels: centred between each side's rope and its handrail
      for (let r = 0; r < 2; r++) {
        const a = r * n + i0;
        const b = r * n + i1;
        _t.x = (this.px[a] + this.px[b]) * 0.5 + _y.x * POST_H * 0.5;
        _t.y = (this.py[a] + this.py[b]) * 0.5 + _y.y * POST_H * 0.5;
        _t.z = (this.pz[a] + this.pz[b]) * 0.5 + _y.z * POST_H * 0.5;
        const f = this.cols[k * 3 + 1 + r];
        f.setTranslation(_t);
        f.setRotation(_r);
      }
    }
  }

  /** Forget last frame's loads (the owner calls it once per frame before `addLoad`). */
  beginLoads(): void {
    if (!this.loaded) return;
    this.load.fill(0);
    this.loaded = false;
  }

  /** Colliders on / off (flat worlds, hidden structures). */
  setActive(on: boolean): void {
    for (const c of this.cols) c.setEnabled(on);
    if (on) this.placeColliders();
  }

  /** A load (kg) at a LOCAL point on the deck (car / walker), until the next `beginLoads`: the 2 nearest nodes of each rope take it. */
  addLoad(x: number, z: number, mass: number): void {
    const { n, N } = this;
    // param along the deck centre line
    let best = -1;
    let bd = 1e18;
    for (let i = 0; i < n; i++) {
      const cx = (this.px[i] + this.px[n + i]) * 0.5 - x;
      const cz = (this.pz[i] + this.pz[n + i]) * 0.5 - z;
      const d = cx * cx + cz * cz;
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0) return;
    // lateral share: closer to the left rope = more on it
    const lx = this.px[best] - x, lz = this.pz[best] - z;
    const rx = this.px[n + best] - x, rz = this.pz[n + best] - z;
    const dl = Math.sqrt(lx * lx + lz * lz);
    const dr = Math.sqrt(rx * rx + rz * rz);
    const wl = dr / Math.max(1e-3, dl + dr);
    // the second node: the nearer neighbour along the deck
    let j = best === 0 ? 1 : best === N ? N - 1 : best - 1;
    if (best > 0 && best < N) {
      const ax = (this.px[best - 1] + this.px[n + best - 1]) * 0.5 - x, az = (this.pz[best - 1] + this.pz[n + best - 1]) * 0.5 - z;
      const bx = (this.px[best + 1] + this.px[n + best + 1]) * 0.5 - x, bz = (this.pz[best + 1] + this.pz[n + best + 1]) * 0.5 - z;
      if (bx * bx + bz * bz < ax * ax + az * az) j = best + 1;
    }
    const share = mass * 0.5;
    this.load[best] += share * wl;
    this.load[n + best] += share * (1 - wl);
    if (j >= 0 && j <= N) {
      this.load[j] += share * wl;
      this.load[n + j] += share * (1 - wl);
    }
    this.loaded = true;
    this.wake();
  }

  wake(): void {
    this.awake = true;
    this.still = 0;
  }

  /** One fixed step: verlet + constraints (12 iterations) + colliders. */
  step(dt: number, windX: number, windZ: number): void {
    if (!this.awake) return;
    const { n, N } = this;
    const px = this.px, py = this.py, pz = this.pz, ox = this.ox, oy = this.oy, oz = this.oz;
    const damp = this.loaded ? 0.965 : 0.992;
    const g = -9.81 * dt * dt;
    this.wind += dt;
    const sway = Math.sin(this.wind * 0.9) * 0.6 + Math.sin(this.wind * 2.3) * 0.25;
    const wx = windX * 0.02 * sway * dt * dt;
    const wz = windZ * 0.02 * sway * dt * dt;
    let motion = 0;
    for (let k = 0; k < 2 * n; k++) {
      if (this.pin[k]) continue;
      const vx = (px[k] - ox[k]) * damp;
      const vy = (py[k] - oy[k]) * damp;
      const vz = (pz[k] - oz[k]) * damp;
      ox[k] = px[k];
      oy[k] = py[k];
      oz[k] = pz[k];
      px[k] += vx + wx;
      py[k] += vy + g;
      pz[k] += vz + wz;
      motion = Math.max(motion, Math.abs(vx) + Math.abs(vy) + Math.abs(vz));
    }
    const A = this.anchor;
    for (let r = 0; r < 2; r++) {
      const a = r * n;
      const b = r * n + N;
      if (this.pin[a]) {
        px[a] = A[r * 3];
        py[a] = A[r * 3 + 1];
        pz[a] = A[r * 3 + 2];
      }
      if (this.pin[b]) {
        px[b] = A[6 + r * 3];
        py[b] = A[7 + r * 3];
        pz[b] = A[8 + r * 3];
      }
    }
    const rest = this.rest;
    const width = this.width;
    const diag = this.diag;
    for (let it = 0; it < 12; it++) {
      // ropes (tension only)
      for (let r = 0; r < 2; r++) {
        for (let i = 0; i < N; i++) {
          if (this.cut[r * N + i]) continue;
          this.link(r * n + i, r * n + i + 1, rest, true);
        }
      }
      // planks: rigid cross links + shear diagonals
      for (let i = 0; i < n; i++) {
        if (!this.plank[i]) continue;
        this.link(i, n + i, width, false);
        if (i < N && this.plank[i + 1]) {
          this.link(i, n + i + 1, diag, true);
          this.link(n + i, i + 1, diag, true);
        }
      }
    }
    // bounds for deck queries
    let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (let k = 0; k < 2 * n; k++) {
      if (px[k] < x0) x0 = px[k];
      if (px[k] > x1) x1 = px[k];
      if (py[k] < y0) y0 = py[k];
      if (py[k] > y1) y1 = py[k];
      if (pz[k] < z0) z0 = pz[k];
      if (pz[k] > z1) z1 = pz[k];
    }
    this.minX = x0 - 1;
    this.maxX = x1 + 1;
    this.minY = y0;
    this.maxY = y1;
    this.minZ = z0 - 1;
    this.maxZ = z1 + 1;
    this.placeColliders();
    // sleep when still and unloaded for 1.5 s (wind sway is too small to matter then)
    if (motion < 2e-4) {
      this.still += dt;
      if (this.still > 1.5) this.awake = false;
    } else this.still = 0;
  }

  /** Distance constraint between nodes a and b (mass-weighted; pinned = immovable). */
  private link(a: number, b: number, rest: number, tensionOnly: boolean): void {
    const px = this.px, py = this.py, pz = this.pz;
    const dx = px[b] - px[a];
    const dy = py[b] - py[a];
    const dz = pz[b] - pz[a];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (tensionOnly && d2 <= rest * rest) return;
    const d = Math.sqrt(d2);
    if (d < 1e-6) return;
    const wa = this.pin[a] ? 0 : 1 / (NODE_MASS + this.load[a]);
    const wb = this.pin[b] ? 0 : 1 / (NODE_MASS + this.load[b]);
    const w = wa + wb;
    if (w <= 0) return;
    const k = (d - rest) / (d * w);
    px[a] += dx * k * wa;
    py[a] += dy * k * wa;
    pz[a] += dz * k * wa;
    px[b] -= dx * k * wb;
    py[b] -= dy * k * wb;
    pz[b] -= dz * k * wb;
  }

  // ─────────────────────────────── damage ───────────────────────────────

  /** D01 hit (LOCAL): bullets near a rope cut it, blasts damage every segment in reach and blow out planks. */
  hit(h: DamageHit): void {
    const I = h.input;
    const p = I.position;
    const { n, N } = this;
    const small = I.kind === 'bullet' || ((I.radius ?? 0) < 1.5 && I.kind !== 'fire');
    const R = Math.max(0.5, I.radius ?? 0);
    let any = false;
    for (let r = 0; r < 2; r++) {
      for (let i = 0; i < N; i++) {
        const k = r * N + i;
        if (this.cut[k]) continue;
        const a = r * n + i;
        const d = segDist(p.x, p.y, p.z, this.px[a], this.py[a], this.pz[a], this.px[a + 1], this.py[a + 1], this.pz[a + 1]);
        if (small) {
          if (d < 1.2 + R) {
            this.dmg[k] += Math.max(h.amount, this.o.ropeHp * 0.75) * (1.4 - (0.8 * d) / (1.2 + R));
            any = true;
          }
        } else if (d < R + 0.5) {
          const f = 1 - d / (R + 0.5);
          this.dmg[k] += h.amount * (0.4 + 0.6 * f);
          any = true;
        }
        if (this.dmg[k] >= this.o.ropeHp) this.snap(r, i);
      }
    }
    // planks blown out by blasts
    if (!small && I.kind !== 'fire') {
      const pr = R * this.o.plankBlast;
      for (let i = 1; i < N; i++) {
        if (!this.plank[i]) continue;
        const cx = (this.px[i] + this.px[n + i]) * 0.5 - p.x;
        const cy = (this.py[i] + this.py[n + i]) * 0.5 - p.y;
        const cz = (this.pz[i] + this.pz[n + i]) * 0.5 - p.z;
        if (cx * cx + cy * cy + cz * cz < pr * pr && h.amount > this.o.ropeHp * 0.5) {
          this.plank[i] = 0;
          any = true;
          this.plankDebris(i, p);
        }
      }
    }
    if (any) this.wake();
    // a kick: nodes near the hit jump away from it
    if (!small) {
      const kick = Math.min(3, h.amount / 200) * 0.016;
      for (let k = 0; k < 2 * n; k++) {
        if (this.pin[k]) continue;
        const dx = this.px[k] - p.x, dy = this.py[k] - p.y, dz = this.pz[k] - p.z;
        const d2 = dx * dx + dy * dy + dz * dz;
        if (d2 > (R + 4) * (R + 4)) continue;
        const d = Math.sqrt(d2) + 0.5;
        this.ox[k] -= (dx / d) * kick;
        this.oy[k] -= (dy / d) * kick - kick * 0.5;
        this.oz[k] -= (dz / d) * kick;
      }
      this.wake();
    }
  }

  /** Cut rope r at segment i. */
  snap(r: number, i: number): void {
    const k = r * this.N + i;
    if (this.cut[k]) return;
    this.cut[k] = 1;
    this.cuts++;
    this.broken = true;
    this.wake();
    const a = r * this.n + i;
    this.onCut?.((this.px[a] + this.px[a + 1]) * 0.5, (this.py[a] + this.py[a + 1]) * 0.5, (this.pz[a] + this.pz[a + 1]) * 0.5, r);
  }

  /** Cut both ropes in the middle (command). */
  cutMiddle(side: 'both' | 'left' | 'right' = 'both'): void {
    const i = Math.floor(this.N / 2);
    if (side !== 'right') this.snap(0, i);
    if (side !== 'left') this.snap(1, i);
  }

  /** Release an end (its platform is gone): the bridge hangs from the other end. */
  release(end: 0 | 1): void {
    const { n, N } = this;
    for (let r = 0; r < 2; r++) this.pin[r * n + (end === 0 ? 0 : N)] = 0;
    this.broken = true;
    this.wake();
  }

  private plankDebris(i: number, from: THREE.Vector3): void {
    const D = this.ctx.damage?.debris;
    if (!D) return;
    const n = this.n;
    _p.set((this.px[i] + this.px[n + i]) * 0.5, (this.py[i] + this.py[n + i]) * 0.5, (this.pz[i] + this.pz[n + i]) * 0.5);
    _s.subVectors(_p, from).normalize().multiplyScalar(9);
    _s.y += 4;
    D.spawn({ position: _p, half: _x.set(this.width * 0.5, 0.05, 0.22), shape: 'slab', look: 'wood', color: PLANK, velocity: _s, life: 6, collide: 'world', settle: 'fade' });
  }

  // ─────────────────────────────── queries ───────────────────────────────

  /**
   * Deck top (LOCAL y) under (x, z) at or below maxY, or −Infinity: the walker stands on the planks (within the deck
   * width, intact planks only).
   */
  deckAt(x: number, z: number, maxY: number): number {
    if (x < this.minX || x > this.maxX || z < this.minZ || z > this.maxZ || this.minY - 1 > maxY) return -Infinity;
    const { n, N } = this;
    let best = -Infinity;
    for (let i = 0; i < N; i++) {
      if (!this.plank[i] || !this.plank[i + 1]) continue;
      // the quad L_i, R_i, R_i+1, L_i+1 in plan: bilinear param by projection
      const ax = (this.px[i] + this.px[n + i]) * 0.5, az = (this.pz[i] + this.pz[n + i]) * 0.5;
      const bx = (this.px[i + 1] + this.px[n + i + 1]) * 0.5, bz = (this.pz[i + 1] + this.pz[n + i + 1]) * 0.5;
      const ex = bx - ax, ez = bz - az;
      const L2 = ex * ex + ez * ez;
      if (L2 < 1e-6) continue;
      const t = ((x - ax) * ex + (z - az) * ez) / L2;
      if (t < -0.02 || t > 1.02) continue;
      const qx = ax + ex * t - x, qz = az + ez * t - z;
      // half width in plan at this node (a twisted deck is narrower in plan)
      const wx = this.px[n + i] - this.px[i], wz = this.pz[n + i] - this.pz[i];
      const hw = Math.sqrt(wx * wx + wz * wz) * 0.5 - 0.15;
      if (hw < 0.4 || qx * qx + qz * qz > hw * hw) continue;
      const tt = Math.max(0, Math.min(1, t));
      const y = ((this.py[i] + this.py[n + i]) * (1 - tt) + (this.py[i + 1] + this.py[n + i + 1]) * tt) * 0.5 + 0.06;
      if (y <= maxY && y > best) best = y;
    }
    return best;
  }

  /** Nearest point of the deck centre line to a LOCAL point → out; returns the distance. */
  nearest(x: number, y: number, z: number, out: THREE.Vector3): number {
    const n = this.n;
    let bd = 1e18;
    for (let i = 0; i < n; i++) {
      const cx = (this.px[i] + this.px[n + i]) * 0.5;
      const cy = (this.py[i] + this.py[n + i]) * 0.5;
      const cz = (this.pz[i] + this.pz[n + i]) * 0.5;
      const d = (cx - x) ** 2 + (cy - y) ** 2 + (cz - z) ** 2;
      if (d < bd) {
        bd = d;
        out.set(cx, cy, cz);
      }
    }
    return Math.sqrt(bd);
  }

  get colliders(): number[] {
    return this.colHandles;
  }

  // ─────────────────────────────── render ───────────────────────────────

  /** Bind the render range [i0, i0 + bridgeInstanceCount) of the owner's InstancedMesh and write the colours. */
  bindMesh(mesh: THREE.InstancedMesh, i0: number): void {
    this.mesh = mesh;
    this.i0 = i0;
    const { N } = this;
    let k = i0;
    for (let i = 0; i < N; i++) {
      mesh.setColorAt(k++, _c.set(i % 3 ? PLANK : PLANK2));
      mesh.setColorAt(k++, _c.set(i % 2 ? PLANK2 : PLANK));
    }
    for (let i = 0; i < 2 * N; i++) mesh.setColorAt(k++, _c.set(ROPE));
    const posts = 2 * (Math.floor(N / 2) + 1);
    for (let i = 0; i < posts; i++) mesh.setColorAt(k++, _c.set(POST));
    const rails = 2 * Math.floor(N / 2);
    for (let i = 0; i < rails; i++) mesh.setColorAt(k++, _c.set(ROPE));
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    this.writeMatrices();
  }

  /** Write every instance matrix from the nodes (relative to the mesh position). */
  writeMatrices(): void {
    const mesh = this.mesh;
    if (!mesh) return;
    const { n, N } = this;
    const ox = mesh.position.x, oy = mesh.position.y, oz = mesh.position.z;
    let k = this.i0;
    // planks (2 per segment)
    for (let i = 0; i < N; i++) {
      const on = this.plank[i] && this.plank[i + 1] || this.plank[i] && i === 0 || this.plank[i + 1] && i === N - 1;
      for (let j = 0; j < 2; j++) {
        if (!on) {
          mesh.setMatrixAt(k++, ZERO);
          continue;
        }
        const t = j ? 0.75 : 0.25;
        this.frameAt(i, t);
        _p.x -= ox;
        _p.y -= oy;
        _p.z -= oz;
        _m.makeBasis(_x, _y, _z).scale(_s.set(this.width + 0.35, 0.09, this.rest * 0.4)).setPosition(_p);
        mesh.setMatrixAt(k++, _m);
      }
    }
    // deck ropes
    for (let r = 0; r < 2; r++) {
      for (let i = 0; i < N; i++) {
        const a = r * n + i;
        if (this.cut[r * N + i]) {
          mesh.setMatrixAt(k++, ZERO);
          continue;
        }
        segMatrix(this.px[a] - ox, this.py[a] - oy, this.pz[a] - oz, this.px[a + 1] - ox, this.py[a + 1] - oy, this.pz[a + 1] - oz, 0.09);
        mesh.setMatrixAt(k++, _m);
      }
    }
    // posts (every 2nd node, both sides) + handrails between them
    const P = Math.floor(N / 2) + 1;
    for (let r = 0; r < 2; r++) {
      for (let q = 0; q < P; q++) {
        const i = Math.min(N, q * 2);
        this.upAt(i);
        const a = r * n + i;
        segMatrix(this.px[a] - ox, this.py[a] - oy, this.pz[a] - oz, this.px[a] - ox + _y.x * POST_H, this.py[a] - oy + _y.y * POST_H, this.pz[a] - oz + _y.z * POST_H, 0.11);
        mesh.setMatrixAt(k++, _m);
      }
    }
    for (let r = 0; r < 2; r++) {
      for (let q = 0; q + 1 < P; q++) {
        const i = q * 2;
        const j = Math.min(N, i + 2);
        // a cut rope on that stretch: the handrail goes with it
        if (this.cut[r * N + i] || (i + 1 < N && this.cut[r * N + i + 1])) {
          mesh.setMatrixAt(k++, ZERO);
          continue;
        }
        this.upAt(i);
        const a = r * n + i;
        const x0 = this.px[a] + _y.x * POST_H, y0 = this.py[a] + _y.y * POST_H, z0 = this.pz[a] + _y.z * POST_H;
        this.upAt(j);
        const b = r * n + j;
        segMatrix(x0 - ox, y0 - oy, z0 - oz, this.px[b] + _y.x * POST_H - ox, this.py[b] + _y.y * POST_H - oy, this.pz[b] + _y.z * POST_H - oz, 0.07);
        mesh.setMatrixAt(k++, _m);
      }
    }
  }

  /** Deck frame between node i and i+1 at t → _p (LOCAL centre), _x across, _y up, _z along. */
  private frameAt(i: number, t: number): void {
    const n = this.n;
    const lx = this.px[i] + (this.px[i + 1] - this.px[i]) * t;
    const ly = this.py[i] + (this.py[i + 1] - this.py[i]) * t;
    const lz = this.pz[i] + (this.pz[i + 1] - this.pz[i]) * t;
    const rx = this.px[n + i] + (this.px[n + i + 1] - this.px[n + i]) * t;
    const ry = this.py[n + i] + (this.py[n + i + 1] - this.py[n + i]) * t;
    const rz = this.pz[n + i] + (this.pz[n + i + 1] - this.pz[n + i]) * t;
    _p.set((lx + rx) * 0.5, (ly + ry) * 0.5, (lz + rz) * 0.5);
    _x.set(rx - lx, ry - ly, rz - lz);
    _z.set(
      (this.px[i + 1] + this.px[n + i + 1] - this.px[i] - this.px[n + i]) * 0.5,
      (this.py[i + 1] + this.py[n + i + 1] - this.py[i] - this.py[n + i]) * 0.5,
      (this.pz[i + 1] + this.pz[n + i + 1] - this.pz[i] - this.pz[n + i]) * 0.5,
    );
    if (_x.lengthSq() < 1e-8) _x.set(1, 0, 0);
    if (_z.lengthSq() < 1e-8) _z.set(0, 0, 1);
    _z.normalize();
    _y.crossVectors(_z, _x);
    if (_y.lengthSq() < 1e-8) _y.set(0, 1, 0);
    _y.normalize();
    _x.crossVectors(_y, _z).normalize();
  }

  /** The deck's up vector at node i → _y. */
  private upAt(i: number): void {
    const N = this.N;
    this.frameAt(Math.min(i, N - 1), i >= N ? 1 : 0);
    if (_y.y < 0) _y.negate();
  }

  // ─────────────────────────────── lifecycle ───────────────────────────────

  /** Floating origin: nodes and anchors are LOCAL. */
  shift(dx: number, dz: number): void {
    for (let k = 0; k < this.px.length; k++) {
      this.px[k] -= dx;
      this.ox[k] -= dx;
      this.pz[k] -= dz;
      this.oz[k] -= dz;
    }
    for (let k = 0; k < 12; k += 3) {
      this.anchor[k] -= dx;
      this.anchor[k + 2] -= dz;
    }
    this.minX -= dx;
    this.maxX -= dx;
    this.minZ -= dz;
    this.maxZ -= dz;
  }

  dispose(): void {
    for (const c of this.cols) this.ctx.physics.removeCollider(c);
    this.cols.length = 0;
    this.colHandles.length = 0;
    this.dmgHandle?.unregister();
    this.dmgHandle = null;
    this.mesh = null;
  }
}

const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);

/** _m = a thin box from a to b (square section `t`). */
function segMatrix(ax: number, ay: number, az: number, bx: number, by: number, bz: number, t: number): void {
  _z.set(bx - ax, by - ay, bz - az);
  const L = _z.length();
  if (L < 1e-6) {
    _m.makeScale(0, 0, 0);
    return;
  }
  _z.multiplyScalar(1 / L);
  _x.set(_z.z, 0, -_z.x);
  if (_x.lengthSq() < 1e-6) _x.set(1, 0, 0);
  _x.normalize();
  _y.crossVectors(_z, _x).normalize();
  _m.makeBasis(_x, _y, _z).scale(_s.set(t, t, L + t * 0.5)).setPosition((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
}

/** Distance from point p to segment ab. */
function segDist(px: number, py: number, pz: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number): number {
  const ex = bx - ax, ey = by - ay, ez = bz - az;
  const L2 = ex * ex + ey * ey + ez * ez;
  let t = L2 > 1e-9 ? ((px - ax) * ex + (py - ay) * ey + (pz - az) * ez) / L2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const dx = ax + ex * t - px, dy = ay + ey * t - py, dz = az + ez * t - pz;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
