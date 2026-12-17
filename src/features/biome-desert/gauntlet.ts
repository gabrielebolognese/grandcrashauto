import type { GameContext } from '../../game/contracts';
import { gauntletsNear, type Gauntlet } from '../../terrain/overlays/sites';
import { CFG } from './config';

/**
 * B05 · the Arch Gauntlet RUN: thread the nearest gauntlet's arches (under the crown, between the legs) one after the
 * other — every arch passed pops a counter, the last one drops into slow-mo, the time from the first to the last arch
 * is judged against your best (saved). Works with anything you control (Viper, car, hero). ABSOLUTE geometry.
 */
const LIST: Gauntlet[] = [];

export class GauntletRun {
  /** The gauntlet being watched (nearest within 6 km, refreshed every 2 s). */
  g: Gauntlet | null = null;
  private side: number[] = [];
  private passed: boolean[] = [];
  private t0 = -1;
  private count = 0;
  private findT = 0;
  private slowT = 0;
  private lastX = NaN;
  private lastZ = NaN;
  runs = 0;
  last: { threaded: number; of: number; seconds: number } | null = null;

  constructor(
    private ctx: GameContext,
    private best: () => number,
    private setBest: (s: number) => void,
  ) {}

  /** Per frame (real time for the clock): focus ABSOLUTE x / y / z. */
  update(realDt: number, fx: number, fy: number, fz: number, desertNear: boolean): void {
    if (this.slowT > 0) {
      this.slowT -= realDt;
      if (this.slowT <= 0) this.ctx.game.holdTimeScale('desert.gauntlet', null);
    }
    this.findT -= realDt;
    if (this.findT <= 0) {
      this.findT = 2;
      const moved = !(Math.abs(fx - this.lastX) < 1500 && Math.abs(fz - this.lastZ) < 1500);
      if (desertNear && (moved || !this.g)) {
        this.lastX = fx;
        this.lastZ = fz;
        // cached cells only (Overlays computes them in the background as you approach)
        const list = gauntletsNear(fx, fz, 6000, LIST, undefined, true);
        const g = list[0] ?? null;
        if (g !== this.g) this.watch(g);
      } else if (!desertNear && this.g) this.watch(null);
    }
    const g = this.g;
    if (!g) return;
    if (this.t0 >= 0) this.t0 += realDt;
    for (let k = 0; k < g.arches.length; k++) {
      const a = g.arches[k];
      const tx = -a.uz;
      const tz = a.ux;
      const s = (fx - a.ax) * tx + (fz - a.az) * tz;
      const sg = s >= 0 ? 1 : -1;
      const prev = this.side[k];
      this.side[k] = sg;
      if (prev === 0 || prev === sg || Math.abs(s) > 60) continue;
      // crossed the arch's plane: under the crown and between the legs?
      const across = Math.abs((fx - a.ax) * a.ux + (fz - a.az) * a.uz);
      const under = fy > a.floorY - 8 && fy < a.floorY + a.rise * 0.96;
      if (across < a.span * 0.45 && under && !this.passed[k]) this.pass(k);
    }
  }

  private watch(g: Gauntlet | null): void {
    this.g = g;
    this.side = g ? g.arches.map(() => 0) : [];
    this.passed = g ? g.arches.map(() => false) : [];
    this.t0 = -1;
    this.count = 0;
  }

  private pass(k: number): void {
    const g = this.g!;
    const ctx = this.ctx;
    this.passed[k] = true;
    this.count++;
    if (this.t0 < 0) this.t0 = 0;
    const n = g.arches.length;
    if (this.count < n) {
      ctx.events.emit('toast', { text: `🌉 Arch Gauntlet ${this.count}/${n}${this.count > 1 ? ` · ${this.t0.toFixed(1)} s` : ''}`, ms: 1400 });
      return;
    }
    // the last arch: slow-mo, the time, the record
    const sec = this.t0;
    const best = this.best();
    const rec = best <= 0 || sec < best;
    if (rec) this.setBest(sec);
    this.runs++;
    this.last = { threaded: n, of: n, seconds: Math.round(sec * 10) / 10 };
    ctx.game.holdTimeScale('desert.gauntlet', CFG.gauntlet.slowMo);
    this.slowT = CFG.gauntlet.slowMoS;
    ctx.events.emit('toast', { text: `🌉 ARCH GAUNTLET ${n}/${n} in ${sec.toFixed(1)} s${rec ? ' · NEW BEST!' : ` · best ${best.toFixed(1)} s`}`, ms: 3600 });
    // ready for the next run (back the other way)
    for (let i = 0; i < n; i++) this.passed[i] = false;
    this.count = 0;
    this.t0 = -1;
  }

  /** Threaded so far in the current run. */
  get progress(): { threaded: number; of: number; seconds: number } | null {
    const g = this.g;
    if (!g) return null;
    return { threaded: this.count, of: g.arches.length, seconds: Math.max(0, Math.round(this.t0 * 10) / 10) };
  }

  dispose(): void {
    if (this.slowT > 0) this.ctx.game.holdTimeScale('desert.gauntlet', null);
    this.slowT = 0;
  }
}
