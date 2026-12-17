import type { GameContext } from '../../game/contracts';
import { audioOut, glide, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N14 · Whiplash WebAudio (sfx bus, silent until audio runs): the coupling clank + cable twang, the taut snap,
 * the CUT (a steel ping and a whoosh), the cable whistle rising with the tip speed (one continuous voice) and the
 * crack's own top end (the N-wave body comes from Audio's sonic boom via `aerofx.crack`).
 */
export class WhipSound {
  private whistle: { os: OscillatorNode; os2: OscillatorNode; n: AudioBufferSourceNode; f: BiquadFilterNode; g: GainNode } | null = null;
  private lastClank = -9;

  constructor(private ctx: GameContext) {}

  private burst(type: BiquadFilterType, f0: number, f1: number, len: number, gain: number, q = 1, delay = 0): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + delay;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + len);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    src.connect(f).connect(g).connect(dest);
    src.start(t, Math.random() * 1.5);
    src.stop(t + len + 0.05);
  }

  private tone(type: OscillatorType, f0: number, f1: number, len: number, gain: number, delay = 0): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + delay;
    const os = ac.createOscillator();
    os.type = type;
    os.frequency.setValueAtTime(f0, t);
    os.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + len);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    os.connect(g).connect(dest);
    os.start(t);
    os.stop(t + len + 0.05);
  }

  /** A car couples on: a heavy clank and the cable's twang. */
  couple(n: number): void {
    this.burst('bandpass', 1800, 600, 0.12, 0.5, 6);
    this.tone('square', 190, 120, 0.09, 0.12);
    const f = 260 + Math.min(40, n) * 9;
    this.tone('sawtooth', f, f * 0.96, 0.55, 0.07, 0.02);
    this.tone('triangle', f * 2.01, f * 1.9, 0.4, 0.05, 0.02);
  }

  /** A slack cable snaps taut (rate-limited): a clank scaled by the jerk. */
  clank(strength: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const t = o.ac.currentTime;
    if (t - this.lastClank < 0.05) return;
    this.lastClank = t;
    const k = Math.min(1, strength);
    this.burst('bandpass', 2600, 700, 0.09, 0.25 + 0.35 * k, 5);
    this.tone('triangle', 520 + Math.random() * 120, 300, 0.2, 0.06 + 0.08 * k);
  }

  /** CUT: every cable lets go at once. */
  cut(n: number): void {
    const k = Math.min(1, n / 20);
    for (let i = 0; i < Math.min(5, 1 + n / 6); i++) this.tone('triangle', 1400 + i * 230, 700 + i * 90, 0.35, 0.08, i * 0.035);
    this.burst('highpass', 4000, 900, 0.5, 0.25 + 0.3 * k, 0.7);
    this.burst('lowpass', 900, 120, 0.7, 0.3 + 0.3 * k, 0.8, 0.05);
  }

  /** On / off chirp. */
  chirp(on: boolean): void {
    this.tone('triangle', on ? 420 : 900, on ? 1100 : 300, 0.16, 0.2);
    if (on) this.burst('bandpass', 2000, 800, 0.1, 0.2, 5, 0.08);
  }

  /** The crack's top end (Audio plays the sonic N-wave itself). */
  crack(): void {
    this.burst('highpass', 9000, 2000, 0.08, 0.9, 0.7);
    this.burst('lowpass', 2500, 60, 1.4, 0.8, 0.6, 0.02);
    this.tone('sine', 90, 28, 1.1, 0.7);
  }

  /** Soft crack: a whip whistle-snap. */
  snap(): void {
    this.burst('bandpass', 5000, 1400, 0.16, 0.6, 3);
    this.tone('sine', 2200, 600, 0.25, 0.12);
  }

  /** The cable whistle: level 0..1 (tip speed). One voice, created on demand, stopped when quiet. */
  setWhistle(level: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    if (!this.whistle) {
      if (level < 0.03) return;
      const os = ac.createOscillator();
      os.type = 'sine';
      os.frequency.value = 500;
      const os2 = ac.createOscillator();
      os2.type = 'sine';
      os2.frequency.value = 507;
      const n = ac.createBufferSource();
      n.buffer = noiseBuffer(ac);
      n.loop = true;
      const f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.Q.value = 4;
      f.frequency.value = 900;
      const g = ac.createGain();
      g.gain.value = 0;
      os.connect(g);
      os2.connect(g);
      n.connect(f).connect(g);
      g.connect(dest);
      os.start();
      os2.start();
      n.start();
      this.whistle = { os, os2, n, f, g };
    }
    const w = this.whistle;
    const l = Math.max(0, Math.min(1, level));
    glide(w.g.gain, l * 0.09, ac, 0.12);
    glide(w.os.frequency, 380 + l * 2400, ac, 0.1);
    glide(w.os2.frequency, 386 + l * 2440, ac, 0.1);
    glide(w.f.frequency, 600 + l * 4200, ac, 0.1);
    if (l < 0.01 && w.g.gain.value < 0.002) this.stopWhistle();
  }

  private stopWhistle(): void {
    const w = this.whistle;
    if (!w) return;
    this.whistle = null;
    for (const s of [w.os, w.os2, w.n]) {
      try {
        s.stop();
      } catch {
        /* stopped */
      }
    }
  }

  dispose(): void {
    this.stopWhistle();
  }
}
