import * as THREE from 'three';
import { reportError } from '../../core/debugOverlay';
import { len2 } from '../../core/math';
import type { GameContext } from '../../game/contracts';
import { CFG } from './config';
import type { Pulses } from './pulses';
import type { CrystalSound } from './sound';
import '../../terrain/api';

/**
 * B13 · the resonance chain. A crystal giant shatters → a hum pulse (a ring of light runs across every crystal
 * surface at `speed` m/s) → crystals within `radius` m resonate after delay + d / speed s and take
 * (1 − d / radius) × dmgK of their (toughness-scaled) break threshold; accumulated past it, they shatter in turn and
 * send out their own pulse (depth + 1, ≤ maxDepth, low quality 2), ≤ maxBreaks per chain, ≤ one W04 break per `gap`
 * s so a valley goes in a rolling, ringing cascade, never all in one frame. Scatter crystals in the ring crack and
 * shatter as it passes (≤ `scatter` per pulse). Everything is ABSOLUTE (no origin-shift state).
 */

/** Crystal giant kinds (W04 model keys) → break-threshold multiplier (towers crack easily). */
export const CRYSTAL_KINDS: Record<string, number> = { colossus: 1, crystalNeedle: 0.9, crystalTower: 0.6, 'lm.crystalSpire': 1, 'lm.lanternSpire': 1, 'lm.prism': 2, 'lm.singingRing': 1.2, 'lm.crystalCathedral': 1.5 };
export const isCrystalKind = (k: string): boolean => CRYSTAL_KINDS[k] !== undefined;

interface Chain {
  n: number;
  breaks: number;
  cracks: number;
  ax: number;
  az: number;
  last: number;
  slowed: boolean;
  toastAt: number;
}
interface Job {
  t: number;
  chain: Chain;
  depth: number;
  giant: boolean;
  id: string;
  ax: number;
  ay: number;
  az: number;
  frac: number;
  size: number;
  dx: number;
  dz: number;
}

const PULSE_COLORS = [0x5ff0ff, 0xff4fd8, 0x8a5aff, 0x9af4ff, 0xff8ae8];
const _p = new THREE.Vector3();

export class Resonance {
  private chains: Chain[] = [];
  private jobs: Job[] = [];
  private ready: Job[] = [];
  private pool: Job[] = [];
  /** Accumulated resonance per giant id (cleared when the world is restored). */
  private res = new Map<string, number>();
  /** Giants we are breaking ourselves: id → the chain + depth their pulse belongs to. */
  private tagged = new Map<string, { chain: Chain; depth: number }>();
  private lastBreak = -1e9;
  private crackT = 0;
  private chainN = 0;
  private buf: number[] = [];
  stats = { chains: 0, breaks: 0, best: 0, pending: 0, scatter: 0 };

  constructor(private ctx: GameContext, private pulses: Pulses, private sound: CrystalSound) {}

  private now(): number {
    return performance.now() / 1000;
  }

  private maxDepth(): number {
    const R = CFG.resonance;
    return this.ctx.quality.level === 'low' ? R.lowDepth : R.maxDepth;
  }

  /** The chain a crystal giant's shatter belongs to (ours, a live one nearby, or a new one) + its depth. */
  private chainOf(id: string, ax: number, az: number): { chain: Chain; depth: number } {
    const t = this.tagged.get(id);
    if (t) {
      this.tagged.delete(id);
      return t;
    }
    const now = this.now();
    for (const c of this.chains) if (now - c.last < 8 && len2(c.ax - ax, c.az - az) < 1500) return { chain: c, depth: 1 };
    const c: Chain = { n: ++this.chainN, breaks: 0, cracks: 0, ax, az, last: now, slowed: false, toastAt: 0 };
    this.chains.push(c);
    if (this.chains.length > 8) this.chains.shift();
    this.stats.chains++;
    return { chain: c, depth: 0 };
  }

  /** A crystal giant shattered (W04 `giantShatter`): pulse + neighbours scheduled. */
  onShatter(id: string, kind: string, lx: number, ly: number, lz: number, height: number): void {
    if (!isCrystalKind(kind) || !CFG.resonance.on) return;
    const R = CFG.resonance;
    const off = this.ctx.origin.offset;
    const ax = lx + off.x;
    const az = lz + off.z;
    const { chain, depth } = this.chainOf(id, ax, az);
    chain.breaks++;
    chain.last = this.now();
    this.stats.breaks++;
    this.stats.best = Math.max(this.stats.best, chain.breaks);
    // the hum you can see: a ring running out across the crystals, and the chord swelling under it
    const life = R.radius / Math.max(1, R.speed) + 0.8;
    this.pulses.ring(lx, lz, R.speed, life, PULSE_COLORS[(depth + chain.n) % PULSE_COLORS.length], 2.6, 30);
    const cam = this.ctx.engine.camera.position;
    const dist = len2(lx - cam.x, lz - cam.z);
    this.sound.hum(dist, 0.6 + Math.min(0.6, height / 500));
    this.feedback(chain);
    if (depth >= this.maxDepth() || chain.breaks >= R.maxBreaks) return;
    // neighbours: every standing crystal giant within the radius
    const G = this.ctx.terrain?.giants;
    if (G) {
      let list: ReturnType<typeof G.near> = [];
      try {
        list = G.near(lx, lz, R.radius);
      } catch {
        list = [];
      }
      for (const g of list) {
        if (g.id === id || g.state !== 'standing' || !isCrystalKind(g.kind)) continue;
        const d = len2(g.ax - ax, g.az - az);
        if (d > R.radius) continue;
        const j = this.job();
        j.t = R.delay + d / Math.max(1, R.speed);
        j.chain = chain;
        j.depth = depth;
        j.giant = true;
        j.id = g.id;
        j.ax = g.ax;
        j.ay = g.ay;
        j.az = g.az;
        j.frac = (1 - d / R.radius) * R.dmgK;
        j.size = g.height;
        j.dx = d > 1 ? (g.ax - ax) / d : 1;
        j.dz = d > 1 ? (g.az - az) / d : 0;
        this.jobs.push(j);
      }
    }
    // the small crystals in the ring crack as it passes
    const T = this.ctx.terrain;
    if (T?.scatterNear && T.breakAt) {
      const buf = this.buf;
      let n = 0;
      try {
        n = T.scatterNear('crystals.crystal', _p.set(lx, ly, lz), R.radius, buf, R.scatter);
      } catch {
        n = 0;
      }
      for (let k = 0; k < n; k++) {
        const o = k * 5;
        const d = len2(buf[o] - lx, buf[o + 2] - lz);
        const j = this.job();
        j.t = R.delay * 0.6 + d / Math.max(1, R.speed);
        j.chain = chain;
        j.depth = depth;
        j.giant = false;
        j.id = '';
        j.ax = buf[o] + off.x;
        j.ay = buf[o + 1];
        j.az = buf[o + 2] + off.z;
        j.frac = 1;
        j.size = buf[o + 4] * 8;
        j.dx = 0;
        j.dz = 0;
        this.jobs.push(j);
      }
    }
  }

  private job(): Job {
    return this.pool.pop() ?? { t: 0, chain: null as unknown as Chain, depth: 0, giant: false, id: '', ax: 0, ay: 0, az: 0, frac: 0, size: 0, dx: 0, dz: 0 };
  }

  /** Toast + slow-mo as a chain grows. */
  private feedback(c: Chain): void {
    const now = this.now();
    if (c.breaks >= 3 && now >= c.toastAt) {
      c.toastAt = now + 0.9;
      this.ctx.events.emit('toast', { text: `💎 RESONANCE ×${c.breaks}`, ms: 1400 });
    }
    if (!c.slowed && c.breaks >= CFG.resonance.slowAt) {
      c.slowed = true;
      try {
        this.ctx.game.slowMo(0.45, 1.6);
      } catch {
        /* optional */
      }
    }
  }

  update(dt: number): void {
    const jobs = this.jobs;
    this.stats.pending = jobs.length;
    if (!jobs.length) return;
    const ready = this.ready;
    ready.length = 0;
    for (let i = jobs.length - 1; i >= 0; i--) {
      const j = jobs[i];
      j.t -= dt;
      if (j.t > 0) continue;
      ready.push(j);
      jobs[i] = jobs[jobs.length - 1];
      jobs.pop();
    }
    for (let k = ready.length - 1; k >= 0; k--) {
      const j = ready[k];
      try {
        if (j.giant) this.resonateGiant(j);
        else this.resonateScatter(j);
      } catch (err) {
        reportError('[crystals] resonance step failed', err);
      }
    }
  }

  private resonateScatter(j: Job): void {
    const off = this.ctx.origin.offset;
    _p.set(j.ax - off.x, j.ay + 0.5, j.az - off.z);
    const n = this.ctx.terrain?.breakAt?.(_p, Math.max(1.2, j.size * 0.35), 'shake', 80) ?? 0;
    if (n > 0) {
      this.stats.scatter += n;
      j.chain.cracks++;
      const now = this.now();
      if (now > this.crackT) {
        this.crackT = now + 0.07;
        const cam = this.ctx.engine.camera.position;
        this.sound.crack(len2(_p.x - cam.x, _p.z - cam.z));
      }
    }
    this.pool.push(j);
  }

  private resonateGiant(j: Job): void {
    const G = this.ctx.terrain?.giants;
    const R = CFG.resonance;
    if (!G) {
      this.pool.push(j);
      return;
    }
    const off = this.ctx.origin.offset;
    const cam = this.ctx.engine.camera.position;
    _p.set(j.ax - off.x, j.ay + Math.min(30, j.size * 0.15), j.az - off.z);
    const tough = CRYSTAL_KINDS[G.get(j.id)?.kind ?? 'colossus'] ?? 1;
    const acc = (this.res.get(j.id) ?? 0) + j.frac;
    this.res.set(j.id, acc);
    const breaks = acc >= R.breakAt * tough && j.chain.breaks < R.maxBreaks && j.depth < this.maxDepth();
    if (breaks) {
      const now = this.now();
      if (now - this.lastBreak < R.gap) {
        // one W04 break per gap: wait for the slot (the resonance already counted)
        this.res.set(j.id, acc - j.frac);
        j.t = R.gap;
        this.jobs.push(j);
        return;
      }
      this.lastBreak = now;
      this.tagged.set(j.id, { chain: j.chain, depth: j.depth + 1 });
      const ok = G.breakNow(j.id, j.dx, j.dz, true);
      if (!ok) this.tagged.delete(j.id);
    } else {
      // it rings and cracks, but holds
      this.ctx.damage?.debris.burst(_p, { count: 5, size: 1 + Math.min(3, j.size / 60), look: 'crystal', speed: 9 });
      j.chain.cracks++;
    }
    this.sound.crack(len2(_p.x - cam.x, _p.z - cam.z));
    this.pool.push(j);
  }

  /** The nearest crystal giant shatter came from us (W04 breakNow) — read-only for the status. */
  get pending(): number {
    return this.jobs.length;
  }

  clear(): void {
    for (const j of this.jobs) this.pool.push(j);
    this.jobs.length = 0;
    this.res.clear();
    this.tagged.clear();
    this.chains.length = 0;
  }
}
