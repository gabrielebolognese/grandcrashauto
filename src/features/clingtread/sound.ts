import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N11 · Clingtread WebAudio (sfx bus, silent until audio runs): the suction squelch when the tyres grab a face,
 * the wet THWACK of a let go, a chirp on toggle, and the wind rising with the fall speed (one continuous voice).
 */
export class ClingSound {
  private wind: { src: AudioBufferSourceNode; f: BiquadFilterNode; g: GainNode } | null = null;
  private last = -9;

  constructor(private ctx: GameContext) {}

  private now(): number {
    return audioOut(this.ctx)?.ac.currentTime ?? 0;
  }

  /** Filtered noise burst: type, start → end frequency, length, gain. */
  private burst(type: BiquadFilterType, f0: number, f1: number, len: number, gain: number, q = 1): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + len);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    src.connect(f).connect(g).connect(dest);
    src.start(t, Math.random() * 1.5);
    src.stop(t + len + 0.05);
  }

  private tone(type: OscillatorType, f0: number, f1: number, len: number, gain: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const os = ac.createOscillator();
    os.type = type;
    os.frequency.setValueAtTime(f0, t);
    os.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + len);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    os.connect(g).connect(dest);
    os.start(t);
    os.stop(t + len + 0.05);
  }

  /** The tyres grab a new face: a wet suction squelch (rate-limited). */
  squelch(strength = 1): void {
    const t = this.now();
    if (t - this.last < 0.12) return;
    this.last = t;
    this.burst('bandpass', 380, 1500, 0.22, 0.35 * strength, 3);
    this.tone('sine', 140, 420, 0.16, 0.18 * strength);
  }

  /** Let go: a wet THWACK. */
  thwack(): void {
    this.burst('lowpass', 2400, 160, 0.35, 0.7, 0.8);
    this.tone('sine', 110, 38, 0.4, 0.6);
    this.burst('bandpass', 900, 300, 0.18, 0.4, 4);
  }

  /** On / off chirp. */
  chirp(on: boolean): void {
    this.tone('triangle', on ? 520 : 880, on ? 1240 : 380, 0.14, 0.22);
  }

  /** Wind while falling: level 0..1 (fall speed). */
  setWind(level: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    if (!this.wind) {
      if (level < 0.02) return;
      const { ac, dest } = o;
      const src = ac.createBufferSource();
      src.buffer = noiseBuffer(ac);
      src.loop = true;
      const f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.Q.value = 0.7;
      f.frequency.value = 400;
      const g = ac.createGain();
      g.gain.value = 0;
      src.connect(f).connect(g).connect(dest);
      src.start();
      this.wind = { src, f, g };
    }
    const w = this.wind;
    const t = o.ac.currentTime;
    w.g.gain.setTargetAtTime(Math.min(0.5, level * 0.5), t, 0.15);
    w.f.frequency.setTargetAtTime(300 + level * 1600, t, 0.2);
    if (level < 0.01 && w.g.gain.value < 0.005) {
      try {
        w.src.stop();
      } catch {
        /* stopped */
      }
      this.wind = null;
    }
  }

  dispose(): void {
    if (this.wind) {
      try {
        this.wind.src.stop();
      } catch {
        /* stopped */
      }
      this.wind = null;
    }
  }
}
