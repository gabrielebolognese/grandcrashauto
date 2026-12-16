import { CONFIG } from '../../config';
import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * The director's few sounds until F11 / F14 own them (they listen to `directorShot`): the clapperboard on a take, a
 * soft whip on each cut, a deep time-stretch drop when the impact slow-mo hits. Through the game's AudioContext + sfx
 * bus (volume settings apply); silent when audio isn't running or F11's cinematic sound exists.
 */
export class DirectorSound {
  private noise: AudioBuffer | null = null;

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    // T8 hook (F11): F11 plays its own big-moment hits / slow-mo swell but not the director's slate / cut / drop: keep them
    if ((CONFIG.features.cinesound as { director?: boolean } | undefined)?.director) return null;
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 0.8);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 90210;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  private burst(ac: AudioContext, dest: AudioNode, t: number, type: BiquadFilterType, f0: number, f1: number, q: number, peak: number, dur: number): void {
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) f.frequency.exponentialRampToValueAtTime(f1, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + Math.min(0.006, dur * 0.2));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g).connect(dest);
    src.start(t, Math.random() * 0.3);
    src.stop(t + dur + 0.02);
  }

  /** Clapperboard: a dry wooden crack. */
  slate(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime + 0.005;
    this.burst(o.ac, o.dest, t, 'highpass', 1800, 1800, 0.7, 0.22, 0.03);
    this.burst(o.ac, o.dest, t + 0.002, 'bandpass', 720, 520, 2.5, 0.3, 0.09);
  }

  /** A cut: a quick air whip. */
  cut(): void {
    const o = this.out();
    if (!o) return;
    this.burst(o.ac, o.dest, o.ac.currentTime + 0.005, 'bandpass', 600, 3200, 1.4, 0.09, 0.16);
  }

  /** The impact: time stretches (a deep falling drop under the explosion's own boom). */
  impact(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    this.burst(ac, dest, t, 'bandpass', 1600, 120, 1.1, 0.28, 0.7);
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(90, t);
    osc.frequency.exponentialRampToValueAtTime(28, t + 0.9);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.4, t + 0.04);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.1);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 1.15);
  }
}
