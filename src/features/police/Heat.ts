import type { GameContext } from '../../game/contracts';
import { POLICE, type PoliceMode } from './config';

/**
 * R06 · the wanted level. A float 0..5 (the integer part is the level): chaos adds to it, 25 s without new chaos takes
 * one level off, breaking line of sight for 20 s (the units report it) drops it to 0. Mode 'max' pins it at 5, 'off'
 * at 0. Y13's damage tally (when it runs) counts per 10 s window; without it crashes / NPC hits / blasts count.
 */
export class Heat {
  value = 0;
  mode: PoliceMode = 'on';
  /** Seconds since the last gain. */
  private quiet = 0;
  /** `wanted N` hold (s left). */
  private hold = 0;
  private tallyWin = 0;
  private tallyT = 0;
  private lastLevel = 0;

  constructor(private ctx: GameContext) {}

  get level(): number {
    return this.mode === 'off' ? 0 : this.mode === 'max' ? 5 : Math.max(0, Math.min(5, Math.floor(this.value + 1e-6)));
  }

  add(n: number): void {
    if (this.mode !== 'on' || n <= 0) return;
    this.value = Math.min(5.99, this.value + n);
    this.quiet = 0;
  }

  set(level: number): void {
    this.value = Math.max(0, Math.min(5, Math.round(level)));
    this.quiet = 0;
    this.hold = POLICE.heat.holdS;
    if ((this.mode === 'off' && level > 0) || (this.mode === 'max' && level < 5)) this.mode = 'on';
  }

  /** Line of sight lost long enough: they give up. */
  lose(): void {
    if (this.mode !== 'on' || this.hold > 0) return;
    this.value = 0;
  }

  /** Y13 'damageTally' delta (dollars). */
  tally(delta: number): void {
    if (delta > 0) this.tallyWin += delta;
  }

  update(dt: number): void {
    const H = POLICE.heat;
    // Y13 windows of 10 s
    this.tallyT += dt;
    if (this.tallyT >= 10) {
      const w = this.tallyWin;
      if (w > H.tally2) this.add(2);
      else if (w > H.tally1) this.add(1);
      this.tallyWin = 0;
      this.tallyT = 0;
    }
    if (this.hold > 0) this.hold -= dt;
    else {
      this.quiet += dt;
      if (this.quiet >= H.decayS && this.value > 0) {
        this.quiet = 0;
        this.value = Math.max(0, Math.floor(this.value + 1e-6) - 1);
      }
    }
    const l = this.level;
    if (l !== this.lastLevel) {
      const prev = this.lastLevel;
      this.lastLevel = l;
      this.ctx.events.emit('police.heatChanged', { level: l, prev });
      if (l > prev && l >= 1) this.ctx.events.emit('toast', { text: `🚨 Wanted level ${l}` });
      else if (l === 0 && prev > 0) this.ctx.events.emit('toast', { text: '😎 You lost them' });
    }
  }
}
