import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';
import { biomeIndexOf } from '../../terrain/biomes/registry';
import { newBiomeMix, sampleBiome } from '../../terrain/gen/field';
import { newInfo, sampleTerrain } from '../../terrain/gen/height';
import { hash2 } from '../../terrain/gen/noise';

/**
 * B13-b · the crystal fields' own structure lattice (mine, observatory): one candidate cell of `cell` m per kind, a
 * seeded chance, then up to `tries` seeded spots inside the cell's inner 70 % each judged by the kind's `judge`
 * (natural ground + the crystal weight, ABSOLUTE metres) → the best score wins. Deterministic per seed. A cell
 * settles in ctx.tasks slices (one try per call: ≤ ~1 ms), so a scan never hitches; `settleNow` for commands.
 */

export interface CrystalSite {
  key: string;
  kind: string;
  ax: number;
  ay: number;
  az: number;
  yaw: number;
  seed: number;
}

export interface SiteKind {
  kind: string;
  cell: number;
  chance: number;
  tries: number;
  salt: number;
  /** Score a spot (higher wins) or NaN to reject; may set `ay` / `yaw` on the candidate. */
  judge(c: CrystalSite, probe: SiteProbe): number;
}

export interface SiteProbe {
  ground(ax: number, az: number): number;
  crystal(ax: number, az: number): number;
}

const INFO = newInfo();
const MIX = newBiomeMix();
let cidx = -2;
export const PROBE: SiteProbe = {
  ground: (ax, az) => sampleTerrain(ax, az, INFO),
  crystal: (ax, az) => {
    if (cidx === -2) cidx = biomeIndexOf('crystals');
    if (cidx < 0) return 0;
    const m = sampleBiome(ax, az, CONFIG.game.seed, MIX);
    return (m.a === cidx ? 1 - m.t - m.u : 0) + (m.b === cidx ? m.t : 0) + (m.c === cidx ? m.u : 0);
  },
};

interface Pending {
  i: number;
  j: number;
  t: number;
  best: CrystalSite | null;
  score: number;
}

export class SiteLattice {
  private memo = new Map<string, CrystalSite | null>();
  private pending: Pending[] = [];
  private running = false;

  constructor(private ctx: GameContext, readonly k: SiteKind) {}

  private cellKey(i: number, j: number): string {
    return `${i}_${j}`;
  }

  /** One seeded try of cell (i, j). */
  private tryOne(p: Pending): void {
    const seed = CONFIG.game.seed;
    const k = this.k;
    const C = k.cell;
    const ax = (p.i + 0.15 + 0.7 * hash2(seed, p.i, p.j, k.salt + 2 * p.t)) * C;
    const az = (p.j + 0.15 + 0.7 * hash2(seed, p.i, p.j, k.salt + 2 * p.t + 1)) * C;
    const yaw = hash2(seed, p.i, p.j, k.salt + 97 + p.t) * Math.PI * 2;
    const c: CrystalSite = { key: `${k.kind}-${p.i}_${p.j}`, kind: k.kind, ax, ay: 0, az, yaw, seed: Math.floor(hash2(seed, p.i, p.j, k.salt + 501) * 1e9) };
    if (PROBE.crystal(ax, az) < 0.85) return;
    const s = k.judge(c, PROBE);
    if (s === s && s > p.score) {
      p.score = s;
      p.best = c;
    }
  }

  private settle(p: Pending): void {
    this.memo.set(this.cellKey(p.i, p.j), p.best);
  }

  /** Synchronous: the site of cell (i, j) (commands). */
  settleNow(i: number, j: number): CrystalSite | null {
    const key = this.cellKey(i, j);
    const have = this.memo.get(key);
    if (have !== undefined) return have;
    const p: Pending = { i, j, t: 0, best: null, score: -Infinity };
    if (hash2(CONFIG.game.seed, i, j, this.k.salt) < this.k.chance) for (; p.t < this.k.tries; p.t++) this.tryOne(p);
    this.settle(p);
    const q = this.pending.findIndex((x) => x.i === i && x.j === j);
    if (q >= 0) this.pending.splice(q, 1);
    return p.best;
  }

  /** Settled sites whose cell overlaps r m around an ABSOLUTE point; unsettled cells are queued (sliced). */
  near(ax: number, az: number, r: number, out: CrystalSite[] = [], sync = false): CrystalSite[] {
    out.length = 0;
    const C = this.k.cell;
    const i0 = Math.floor((ax - r) / C);
    const i1 = Math.floor((ax + r) / C);
    const j0 = Math.floor((az - r) / C);
    const j1 = Math.floor((az + r) / C);
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const key = this.cellKey(i, j);
        let s = this.memo.get(key);
        if (s === undefined) {
          if (sync) s = this.settleNow(i, j);
          else {
            this.queue(i, j);
            continue;
          }
        }
        if (s) out.push(s);
      }
    }
    out.sort((a, b) => (a.ax - ax) ** 2 + (a.az - az) ** 2 - ((b.ax - ax) ** 2 + (b.az - az) ** 2));
    return out;
  }

  private queue(i: number, j: number): void {
    if (this.pending.some((p) => p.i === i && p.j === j)) return;
    if (!(hash2(CONFIG.game.seed, i, j, this.k.salt) < this.k.chance)) {
      this.memo.set(this.cellKey(i, j), null);
      return;
    }
    this.pending.push({ i, j, t: 0, best: null, score: -Infinity });
    if (this.running) return;
    this.running = true;
    this.ctx.tasks.enqueue(`crystals.${this.k.kind}`, () => {
      const p = this.pending[0];
      if (!p) {
        this.running = false;
        return true;
      }
      if (p.t < this.k.tries) {
        this.tryOne(p);
        p.t++;
      }
      if (p.t >= this.k.tries) {
        this.pending.shift();
        this.settle(p);
      }
      if (this.pending.length) return false;
      this.running = false;
      return true;
    });
  }

  dispose(): void {
    this.ctx.tasks.cancel(`crystals.${this.k.kind}`);
    this.pending.length = 0;
    this.running = false;
  }
}
