import type { GameContext } from '../../game/contracts';
import { NEON_UNIFORMS } from '../../terrain/neon/shader';
import { NEON_CFG } from './config';

/**
 * B23 · The realm beat: a 100 BPM clock (TODO(F14): follow the realm music's beat when F14 exposes one) driving
 * `uNeonBeat` (grid lines, pyramid edges, rings, the retro sun pulse together). A sharp attack, a quick decay,
 * every 4th beat accented. `surge` (the bass drop) adds a big decaying pulse on top. Real time: slow-mo doesn't slow
 * the music.
 */
export class NeonBeat {
  /** 0..1 pulse of the current beat (accented). */
  pulse = 0;
  /** Drop surge 0..1 (decays in ~0.6 s). */
  surge = 0;
  beats = 0;
  private half = 0;
  private t = 0;

  constructor(private readonly ctx: GameContext) {}

  /** `weight` = how much of the realm is around (0 outside: the uniform rests). */
  update(realDt: number, weight: number): void {
    const dt = Math.min(0.1, Math.max(0, realDt));
    this.t += dt;
    const music = (this.ctx.features as unknown as { music?: { beatPhase?(): number } }).music;
    let ph: number;
    let k: number;
    const ext = music?.beatPhase?.();
    if (typeof ext === 'number' && ext >= 0) {
      ph = ext % 1;
      k = Math.floor(ext);
    } else {
      const period = 60 / Math.max(30, NEON_CFG.bpm);
      ph = (this.t % period) / period;
      k = Math.floor(this.t / period);
    }
    const accent = k % 4 === 0 ? 1 : 0.62;
    if (k !== this.beats) {
      this.beats = k;
      // the built-in pulse (no F14 music): a soft kick on the beat
      if (ext === undefined && NEON_CFG.pulse && weight > 0.6) this.ctx.events.emit('neon.sfx', { kind: 'kick', gain: accent * NEON_CFG.pulseGain });
    }
    const half = Math.floor(ph * 2);
    if (half !== this.half) {
      this.half = half;
      if (half === 1 && ext === undefined && NEON_CFG.pulse && weight > 0.6) this.ctx.events.emit('neon.sfx', { kind: 'tick', gain: NEON_CFG.pulseGain });
    }
    this.pulse = Math.exp(-ph * 6.5) * accent;
    this.surge = Math.max(0, this.surge - dt * 1.7);
    NEON_UNIFORMS.uNeonBeat.value = (this.pulse + this.surge * 2.2) * Math.min(1, weight * 1.5);
  }

  drop(): void {
    this.surge = 1;
  }

  dispose(): void {
    NEON_UNIFORMS.uNeonBeat.value = 0;
  }
}
