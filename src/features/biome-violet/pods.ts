import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { LANTERN_H0, LANTERN_POD_R, LANTERN_PODS } from '../../terrain/models/builders/lanternTree';
import { CFG } from './config';
import type { PollenTrail } from './pollenTrail';

/**
 * B14 · BLOOM PODS. Lantern trees carry 7 luminous pods; the pods are part of the tree geometry (0 extra draws), their
 * positions are derived from the tree instances (`terrain.scatterNear('violet.lantern')` → base + yaw-rotated
 * `LANTERN_PODS` offset × scale). Shoot one (weapon rays are tested against the pods), hit / ram / blast / clip a
 * lantern tree, or fly through the pods: a pod POPS like a firework (pink-gold sparks, a small neon flash + boom, a
 * 6 m D01 blast), its tree's other pods crackle after it and the pods of every lantern tree within 25 m follow after
 * 0.15–0.4 s: a chain running through the canopy (≤ 60 pods per chain, ≥ 0.05 s between two pops). A tree whose pods
 * all popped is "spent" (`terrain.scatterRetint` with a negative tint: its pods vanish, it darkens a little) until the
 * world is restored or `spentS` passes. Everything is LOCAL except the tree keys (ABSOLUTE, origin-shift proof).
 */

export const LANTERN = 'violet.lantern';
const NPODS = LANTERN_PODS.length;
const ALL = (1 << NPODS) - 1;

interface Pending {
  /** Pod position (LOCAL) and the tree it hangs on (base LOCAL x/z, ABSOLUTE key). */
  x: number;
  y: number;
  z: number;
  bx: number;
  bz: number;
  key: string;
  pod: number;
  /** Fire time (own clock) and its chain. */
  t: number;
  chain: number;
}

interface TreeState {
  popped: number;
  queued: number;
  t: number;
}

const NEAR: number[] = [];
const NEAR2: number[] = [];
const _p = new THREE.Vector3();
const _q = new THREE.Vector3();
const _d = new THREE.Vector3();
const MAX_PENDING = 160;

export class Pods {
  private pending: Pending[] = [];
  private nPending = 0;
  private trees = new Map<string, TreeState>();
  private chains = new Map<number, number>();
  private nextChain = 1;
  private time = 0;
  private lastPop = -1e9;
  private blastTokens = 0;
  stats = { pops: 0, chains: 0, longest: 0, spent: 0 };

  constructor(
    private ctx: GameContext,
    private trail: PollenTrail,
  ) {
    for (let i = 0; i < MAX_PENDING; i++) this.pending.push({ x: 0, y: 0, z: 0, bx: 0, bz: 0, key: '', pod: 0, t: 0, chain: 0 });
  }

  /** ABSOLUTE key of a tree from its LOCAL base. */
  private keyOf(bx: number, bz: number): string {
    const o = this.ctx.origin.offset;
    return `${Math.round((bx + o.x) * 2)},${Math.round((bz + o.z) * 2)}`;
  }

  private state(key: string): TreeState {
    let s = this.trees.get(key);
    if (s && this.time - s.t > CFG.pods.spentS && s.popped === ALL) {
      this.trees.delete(key);
      s = undefined;
    }
    if (!s) {
      s = { popped: 0, queued: 0, t: this.time };
      this.trees.set(key, s);
    }
    return s;
  }

  /** Pod i of a tree instance (base LOCAL, yaw, scale) → out (LOCAL). */
  podOf(bx: number, by: number, bz: number, yaw: number, scale: number, i: number, out: THREE.Vector3): THREE.Vector3 {
    const p = LANTERN_PODS[i];
    const c = Math.cos(yaw);
    const s = Math.sin(yaw);
    const k = scale * (LANTERN_H0 / 20);
    return out.set(bx + (c * p[0] + s * p[2]) * k, by + p[1] * k, bz + (-s * p[0] + c * p[2]) * k);
  }

  /** Queue pod `pod` of a tree (a no-op when it already popped / is queued). */
  private queue(x: number, y: number, z: number, bx: number, bz: number, key: string, pod: number, delay: number, chain: number): boolean {
    const st = this.state(key);
    const bit = 1 << pod;
    if (st.popped & bit || st.queued & bit) return false;
    const used = this.chains.get(chain) ?? 0;
    if (used >= CFG.pods.maxChain || this.nPending >= MAX_PENDING) return false;
    this.chains.set(chain, used + 1);
    st.queued |= bit;
    const e = this.pending[this.nPending++];
    e.x = x;
    e.y = y;
    e.z = z;
    e.bx = bx;
    e.bz = bz;
    e.key = key;
    e.pod = pod;
    e.t = this.time + delay;
    e.chain = chain;
    return true;
  }

  /** Every pod of a tree instance, nearest to (x, y, z) first after `delay`, the rest crackling after it. */
  private queueTree(bx: number, by: number, bz: number, yaw: number, scale: number, x: number, y: number, z: number, delay: number, chain: number): number {
    const key = this.keyOf(bx, bz);
    const st = this.state(key);
    if ((st.popped | st.queued) === ALL) return 0;
    // nearest pod first
    let best = -1;
    let bd = 1e18;
    for (let i = 0; i < NPODS; i++) {
      if ((st.popped | st.queued) & (1 << i)) continue;
      this.podOf(bx, by, bz, yaw, scale, i, _q);
      const d = _q.distanceToSquared(_d.set(x, y, z));
      if (d < bd) {
        bd = d;
        best = i;
      }
    }
    if (best < 0) return 0;
    let n = 0;
    let t = delay;
    const C = CFG.pods.crackle;
    this.podOf(bx, by, bz, yaw, scale, best, _q);
    if (this.queue(_q.x, _q.y, _q.z, bx, bz, key, best, t, chain)) n++;
    for (let k = 1; k < NPODS; k++) {
      const i = (best + k) % NPODS;
      t += C[0] + (C[1] - C[0]) * Math.random();
      this.podOf(bx, by, bz, yaw, scale, i, _q);
      if (this.queue(_q.x, _q.y, _q.z, bx, bz, key, i, t, chain)) n++;
    }
    return n;
  }

  private newChain(): number {
    const id = this.nextChain++;
    this.chains.set(id, 0);
    this.stats.chains++;
    return id;
  }

  /**
   * Start a chain at the pod nearest to a LOCAL point within `reach` m (pods of standing lantern trees). Returns the
   * pods queued (0 = no pod there). `delay` = seconds before the first pop.
   */
  popNear(p: THREE.Vector3, reach: number, delay = 0): number {
    const T = this.ctx.terrain;
    if (!T?.scatterNear) return 0;
    const n = T.scatterNear(LANTERN, p, reach + 22, NEAR, 48);
    let bi = -1;
    let bp = -1;
    let bd = reach * reach;
    for (let k = 0; k < n; k++) {
      const o = k * 5;
      for (let i = 0; i < NPODS; i++) {
        this.podOf(NEAR[o], NEAR[o + 1], NEAR[o + 2], NEAR[o + 3], NEAR[o + 4], i, _q);
        const d = _q.distanceToSquared(p);
        if (d < bd) {
          bd = d;
          bi = k;
          bp = i;
        }
      }
    }
    if (bi < 0) return 0;
    const o = bi * 5;
    this.podOf(NEAR[o], NEAR[o + 1], NEAR[o + 2], NEAR[o + 3], NEAR[o + 4], bp, _q);
    return this.queueTree(NEAR[o], NEAR[o + 1], NEAR[o + 2], NEAR[o + 3], NEAR[o + 4], _q.x, _q.y, _q.z, delay, this.newChain());
  }

  /** Every pod within `radius` m of a LOCAL point pops (a blast): one chain, nearest trees first. Returns pods queued. */
  blastAt(p: THREE.Vector3, radius: number): number {
    const T = this.ctx.terrain;
    if (!T?.scatterNear || !(radius > 0)) return 0;
    const n = T.scatterNear(LANTERN, p, radius + 22, NEAR, 32);
    let chain = 0;
    let q = 0;
    const r2 = radius * radius;
    for (let k = 0; k < n; k++) {
      const o = k * 5;
      for (let i = 0; i < NPODS; i++) {
        this.podOf(NEAR[o], NEAR[o + 1], NEAR[o + 2], NEAR[o + 3], NEAR[o + 4], i, _q);
        const d2 = _q.distanceToSquared(p);
        if (d2 > r2) continue;
        if (!chain) chain = this.newChain();
        q += this.queueTree(NEAR[o], NEAR[o + 1], NEAR[o + 2], NEAR[o + 3], NEAR[o + 4], _q.x, _q.y, _q.z, Math.sqrt(d2) / 340, chain);
        break;
      }
    }
    return q;
  }

  /** A lantern tree is breaking (scatter interceptor: rammed, clipped, felled): its pods go off as it goes. */
  treeBreaking(bx: number, by: number, bz: number, yaw: number, scale: number): void {
    this.queueTree(bx, by, bz, yaw, scale, bx, by + 12 * scale, bz, 0.05, this.newChain());
  }

  /**
   * A weapon ray (LOCAL origin, unit dir): the first pod it passes within `rayPodMul` × the pod radius, within
   * `rayReach` m, pops after the bullet's flight time. Returns true when it hit one.
   */
  ray(origin: THREE.Vector3, dir: THREE.Vector3): boolean {
    const T = this.ctx.terrain;
    if (!T?.scatterNear) return false;
    const R = CFG.pods.rayReach;
    // march along the ray in 60 m steps (the nearest trees of each step), stop at the first step with a hit
    for (let s0 = 0; s0 < R; s0 += 60) {
      _p.copy(origin).addScaledVector(dir, s0 + 30);
      const n = T.scatterNear(LANTERN, _p, 48, NEAR2, 64);
      let bt = R;
      let bk = -1;
      let bp = -1;
      for (let k = 0; k < n; k++) {
        const o = k * 5;
        const sc = NEAR2[o + 4];
        const pr = LANTERN_POD_R * sc * CFG.pods.rayPodMul;
        for (let i = 0; i < NPODS; i++) {
          this.podOf(NEAR2[o], NEAR2[o + 1], NEAR2[o + 2], NEAR2[o + 3], sc, i, _q);
          const tx = _q.x - origin.x;
          const ty = _q.y - origin.y;
          const tz = _q.z - origin.z;
          const t = tx * dir.x + ty * dir.y + tz * dir.z;
          if (t < 0 || t >= bt) continue;
          const ex = tx - dir.x * t;
          const ey = ty - dir.y * t;
          const ez = tz - dir.z * t;
          if (ex * ex + ey * ey + ez * ez > pr * pr) continue;
          bt = t;
          bk = k;
          bp = i;
        }
      }
      if (bk < 0) continue;
      const o = bk * 5;
      this.podOf(NEAR2[o], NEAR2[o + 1], NEAR2[o + 2], NEAR2[o + 3], NEAR2[o + 4], bp, _q);
      return this.queueTree(NEAR2[o], NEAR2[o + 1], NEAR2[o + 2], NEAR2[o + 3], NEAR2[o + 4], _q.x, _q.y, _q.z, bt / 900, this.newChain()) > 0;
    }
    return false;
  }

  /** Pops that are due (game time). */
  update(dt: number): void {
    this.time += dt;
    this.blastTokens = Math.min(3, this.blastTokens + dt * CFG.pods.blastsPerS);
    if (!this.nPending) return;
    for (let k = 0; k < this.nPending; k++) {
      const e = this.pending[k];
      if (e.t > this.time) continue;
      if (this.time - this.lastPop < CFG.pods.minGap) break; // one pop per gap: a 60-pod chain lasts ≥ 3 s
      this.lastPop = this.time;
      this.pop(e);
      // remove (swap with the last; the order of the rest does not matter)
      const last = this.pending[--this.nPending];
      this.pending[this.nPending] = e;
      this.pending[k] = last;
      break;
    }
    if (!this.nPending) this.chains.clear();
  }

  private pop(e: Pending): void {
    const ctx = this.ctx;
    const st = this.state(e.key);
    const bit = 1 << e.pod;
    st.queued &= ~bit;
    st.popped |= bit;
    st.t = this.time;
    this.stats.pops++;
    const used = this.chains.get(e.chain) ?? 0;
    if (used > this.stats.longest) this.stats.longest = used;
    const P = CFG.pods;
    _p.set(e.x, e.y, e.z);
    // the firework: sparks, a pollen puff, a small neon flash + boom (rate-limited), the 6 m blast
    this.trail.sparks(e.x, e.y, e.z, P.sparks, 12);
    this.trail.burst(e.x, e.y, e.z, 6, 1.5, 2.5);
    if (this.blastTokens >= 1 && ctx.fx.blast) {
      this.blastTokens -= 1;
      ctx.fx.blast({ position: _p, tier: 'small', fireball: 1.3, radius: P.radius, style: 'neon', damage: false, legacy: false, shock: false, chunks: false, fires: false, camera: used <= 1, sound: true, source: 'violet.pod' });
    }
    ctx.damage?.apply({ position: _p, radius: P.radius, impulse: P.impulse, kind: 'explosion', source: 'violet.pod' });
    // the tree is spent once its last pod popped: the pods vanish from the instance
    if (st.popped === ALL) {
      _q.set(e.bx, _p.y, e.bz);
      if (ctx.terrain?.scatterRetint?.(LANTERN, _q, 0.6, -0.62, -0.55, -0.7, 1)) this.stats.spent++;
    }
    // the chain: lantern trees within reach follow
    const T = ctx.terrain;
    if (!T?.scatterNear || used >= P.maxChain) return;
    const n = T.scatterNear(LANTERN, _p, P.neighbour, NEAR, 16);
    for (let k = 0; k < n; k++) {
      const o = k * 5;
      const key = this.keyOf(NEAR[o], NEAR[o + 2]);
      if (key === e.key) continue;
      const s2 = this.trees.get(key);
      if (s2 && (s2.popped | s2.queued) !== 0) continue; // already burning / spent: no second wave
      const D = P.delay;
      this.queueTree(NEAR[o], NEAR[o + 1], NEAR[o + 2], NEAR[o + 3], NEAR[o + 4], e.x, e.y, e.z, D[0] + (D[1] - D[0]) * Math.random(), e.chain);
    }
  }

  /**
   * B14-b · a STRUCTURE pod (walkway lanterns, lodge / dome lamps) popped at a LOCAL point: the same firework (sparks,
   * pollen puff, rate-limited neon flash + boom, the 6 m D01 blast) and the lantern trees within reach follow (one
   * chain per call when `chain` is 0, else that chain). Returns the chain id.
   */
  firework(x: number, y: number, z: number, chain = 0, camera = false): number {
    const ctx = this.ctx;
    const P = CFG.pods;
    this.stats.pops++;
    _p.set(x, y, z);
    this.trail.sparks(x, y, z, P.sparks, 12);
    this.trail.burst(x, y, z, 6, 1.5, 2.5);
    if (this.blastTokens >= 1 && ctx.fx.blast) {
      this.blastTokens -= 1;
      ctx.fx.blast({ position: _p, tier: 'small', fireball: 1.3, radius: P.radius, style: 'neon', damage: false, legacy: false, shock: false, chunks: false, fires: false, camera, sound: true, source: 'violet.pod' });
    }
    ctx.damage?.apply({ position: _p, radius: P.radius, impulse: P.impulse, kind: 'explosion', source: 'violet.pod' });
    const id = chain || this.newChain();
    const T = ctx.terrain;
    if (!T?.scatterNear) return id;
    const n = T.scatterNear(LANTERN, _p, P.neighbour, NEAR, 16);
    for (let k = 0; k < n; k++) {
      const o = k * 5;
      const key = this.keyOf(NEAR[o], NEAR[o + 2]);
      const s2 = this.trees.get(key);
      if (s2 && (s2.popped | s2.queued) !== 0) continue;
      const D = P.delay;
      this.queueTree(NEAR[o], NEAR[o + 1], NEAR[o + 2], NEAR[o + 3], NEAR[o + 4], x, y, z, D[0] + (D[1] - D[0]) * Math.random(), id);
    }
    return id;
  }

  /** Floating origin: queued pods are LOCAL. */
  originShift(dx: number, dz: number): void {
    for (let k = 0; k < this.nPending; k++) {
      const e = this.pending[k];
      e.x -= dx;
      e.z -= dz;
      e.bx -= dx;
      e.bz -= dz;
    }
  }

  get queued(): number {
    return this.nPending;
  }

  /** The world was restored: pods regrow, nothing pending. */
  clear(): void {
    this.nPending = 0;
    this.trees.clear();
    this.chains.clear();
  }
}
