import { BQ } from './config';

/**
 * T8-N11 · the set: a 128 BPM clock in REAL seconds (slow motion doesn't slow the DJ) and its structure in bars:
 * groove (16) → build (16, its very last beat is the silence) → DROP (8) → groove… Bars are COMMITTED 0.3 s before they
 * start, so the sound scheduler (look-ahead) and the show agree; DROP NOW jumps to the build's last 2 bars at the next
 * committed bar line. Listeners: onBar(bar, info), onBeat(beat), onDrop(n).
 */

export type SetPhase = 'groove' | 'build' | 'drop' | 'off';
export const LOOK = 0.3;

export interface BarInfo {
  bar: number;
  phase: SetPhase;
  /** Bar index inside its phase and the phase's length. */
  k: number;
  len: number;
  /** Drop number (1-based) for drop bars. */
  drop: number;
}

export class FestivalSet {
  bpm = 128;
  /** Set time (s) since the start. */
  t = 0;
  running = false;
  /** Visual beat (chases the set beat; game time in slow motion so the crowd bounces slower too). */
  vbeat = 0;
  drops = 0;
  private nextCommit = 0;
  private lastBar = -1;
  private lastBeat = -1;
  private readonly ring: BarInfo[] = [];
  private cur: BarInfo = { bar: -1, phase: 'groove', k: 0, len: 16, drop: 0 };
  private jump = false;
  /** Set by the system: a lost truss = the scratched stop (silence for `stopBars` bars, then the band plays on). */
  stopBars = 0;
  onBar: ((b: BarInfo) => void) | null = null;
  onBeat: ((beat: number, b: BarInfo) => void) | null = null;
  onDrop: ((n: number) => void) | null = null;

  constructor() {
    for (let i = 0; i < 8; i++) this.ring.push({ bar: -1, phase: 'groove', k: 0, len: 16, drop: 0 });
  }

  get spb(): number {
    return 60 / this.bpm;
  }
  get beat(): number {
    return this.t / this.spb;
  }
  /** Start of bar b (set seconds). */
  barStart(b: number): number {
    return b * 4 * this.spb;
  }

  start(): void {
    this.bpm = BQ.bpm;
    this.t = 0;
    this.vbeat = 0;
    this.drops = 0;
    this.nextCommit = 0;
    this.lastBar = -1;
    this.lastBeat = -1;
    this.jump = false;
    this.jumpBuild = false;
    this.stopBars = 0;
    this.cur = { bar: -1, phase: 'groove', k: 0, len: BQ.grooveBars, drop: 0 };
    for (const r of this.ring) r.bar = -1;
    this.running = true;
    this.commitAhead();
  }

  stop(): void {
    this.running = false;
  }

  /** BUILD: the build starts from its first bar at the next free bar line. */
  buildNow(): void {
    this.jumpBuild = true;
  }
  private jumpBuild = false;

  /** DROP NOW: the build's last 2 bars start at the next free bar line. */
  dropNow(): void {
    this.jump = true;
  }

  /** The committed info of bar b (null when not committed yet / too old). */
  info(b: number): BarInfo | null {
    const r = this.ring[((b % 8) + 8) % 8];
    return r.bar === b ? r : null;
  }

  /** Phase info at set time ts (committed bars only; 'off' else). */
  phaseAt(ts: number): BarInfo | null {
    return this.info(Math.floor(ts / (4 * this.spb)));
  }

  /** The bar playing now. */
  get now(): BarInfo {
    return this.info(Math.floor(this.beat / 4)) ?? this.cur;
  }

  /** Beats (fractional) until the next drop's first beat, Infinity if not inside a build. */
  beatsToDrop(): number {
    const b = this.now;
    if (b.phase !== 'build') return Infinity;
    return this.barStart(b.bar + (b.len - b.k)) / this.spb - this.beat;
  }

  private commit(b: number): void {
    const p = this.cur;
    let phase: SetPhase = p.phase, k = p.k + 1, len = p.len, drop = p.drop;
    if (p.bar < 0) {
      phase = 'groove';
      k = 0;
      len = BQ.grooveBars;
    } else if (this.jumpBuild && p.phase !== 'build') {
      this.jumpBuild = false;
      phase = 'build';
      len = BQ.buildBars;
      k = 0;
    } else if (this.jump && (p.phase === 'groove' || p.phase === 'drop' || (p.phase === 'build' && p.k < BQ.buildBars - 2))) {
      this.jump = false;
      phase = 'build';
      len = BQ.buildBars;
      k = len - 2;
    } else if (k >= len) {
      if (p.phase === 'groove') {
        phase = 'build';
        len = BQ.buildBars;
      } else if (p.phase === 'build') {
        phase = 'drop';
        len = BQ.dropBars;
        drop = ++this.drops;
      } else {
        phase = 'groove';
        len = BQ.grooveBars;
      }
      k = 0;
    }
    if (phase === 'build') this.jump = false;
    const r = this.ring[((b % 8) + 8) % 8];
    r.bar = b;
    r.phase = phase;
    r.k = k;
    r.len = len;
    r.drop = drop;
    this.cur = r;
  }

  private commitAhead(): void {
    let guard = 0;
    while (this.barStart(this.nextCommit) - LOOK <= this.t && guard++ < 8) this.commit(this.nextCommit++);
  }

  /** realDt advances the set; gameK = the game time scale (the visual beat slows with slow motion). */
  update(realDt: number, gameK: number): void {
    if (!this.running) return;
    this.t += realDt;
    this.commitAhead();
    // the crowd's beat: slowed in slow motion, otherwise it eases back onto the set
    const sb = this.beat;
    if (gameK >= 0.98) {
      this.vbeat += realDt / this.spb;
      const d = sb - this.vbeat;
      this.vbeat = Math.abs(d) > 8 || Math.abs(d) < 0.01 ? sb : this.vbeat + d * Math.min(1, realDt * 2);
    } else this.vbeat += (realDt * gameK) / this.spb;
    const bar = Math.floor(sb / 4);
    while (this.lastBar < bar) {
      this.lastBar++;
      const inf = this.info(this.lastBar);
      if (!inf) continue;
      if (this.stopBars > 0) this.stopBars--;
      this.onBar?.(inf);
      if (inf.phase === 'drop' && inf.k === 0) this.onDrop?.(inf.drop);
    }
    const beat = Math.floor(sb);
    while (this.lastBeat < beat) {
      this.lastBeat++;
      const inf = this.info(Math.floor(this.lastBeat / 4));
      if (inf) this.onBeat?.(this.lastBeat, inf);
    }
  }

  /**
   * GPU crowd energy now: groove 0.35, the build rises (hands up in its last 4 bars), the silent beat = 0 (they crouch),
   * the drop = 1 (then easing to 0.75), the scratched stop = 0.
   */
  energy(): number {
    const b = this.now;
    if (this.stopBars > 0) return 0;
    const inBar = (this.beat / 4) - b.bar;
    if (b.phase === 'groove') return 0.35;
    if (b.phase === 'build') {
      if (b.k === b.len - 1 && inBar >= 0.75) return 0;
      return 0.3 + 0.45 * (b.k / b.len);
    }
    return b.k < 2 ? 1 : 0.8;
  }
}
