import type { GameContext } from '../../game/contracts';
import type { PetMat } from './config';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N13 · petrify sounds, synthesized through the game's AudioContext + sfx bus: the pulse (a crystalline ring over a
 * cold hush), the conversion ticks of the wave, shatters per material (glass tinkling roar, marble crunch + rumble, ice
 * crack + hiss, gold clang then a coin rain), the gold dent and the thaw (crust crackle).
 */
export class PetrifySound {
  private noise: AudioBuffer | null = null;
  private lastTick = 0;
  private lastShatter = 0;
  private shatters = 0;

  constructor(private readonly ctx: GameContext) {}

  private out(): Out | null {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 2);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let s = 7741;
    for (let i = 0; i < len; i++) {
      s = (s * 16807) % 2147483647;
      d[i] = (s / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  private tone(o: Out, type: OscillatorType, f0: number, f1: number, t0: number, att: number, dur: number, vol: number): void {
    const { ac, dest } = o;
    const osc = ac.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t0);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(dest);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }

  private burst(o: Out, t0: number, dur: number, vol: number, type: BiquadFilterType, f0: number, f1: number, att = 0.003): void {
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(f0, t0);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f).connect(g).connect(dest);
    src.start(t0, Math.random() * 1.5);
    src.stop(t0 + dur + 0.05);
  }

  /** The pulse: a crystalline ring (pitched by material) over a cold hush. k = 0..1 size. */
  pulse(kind: PetMat, k: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const base = kind === 'gold' ? 1046 : kind === 'marble' ? 523 : kind === 'ice' ? 1568 : 2093;
    const v = 0.05 + 0.05 * k;
    this.tone(o, 'sine', base, base, t, 0.004, 2.2, v);
    this.tone(o, 'sine', base * 1.5, base * 1.5, t + 0.04, 0.004, 1.8, v * 0.7);
    this.tone(o, 'sine', base * 2.01, base * 2.01, t + 0.08, 0.004, 1.4, v * 0.5);
    this.tone(o, 'triangle', base * 3.02, base * 3.02, t + 0.12, 0.002, 1.0, v * 0.3);
    this.burst(o, t, 0.9, 0.08 + 0.08 * k, 'highpass', 7000, 3000, 0.08);
    this.tone(o, 'sine', 70, 40, t, 0.01, 0.6, 0.25 * k);
  }

  /** One conversion of the sweeping wave (rate-limited). */
  tick(kind: PetMat): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    if (t - this.lastTick < 0.035) return;
    this.lastTick = t;
    const f = (kind === 'marble' ? 900 : kind === 'gold' ? 1600 : 2600) * (0.9 + Math.random() * 0.25);
    this.tone(o, 'sine', f, f * 0.98, t, 0.001, 0.18, 0.035);
  }

  /** A statue shatters. k = 0..1 size, dist = metres from the camera. */
  shatter(kind: PetMat, k: number, dist: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    // dominoes: thin out bursts in the same instant
    if (t - this.lastShatter < 0.05) {
      if (++this.shatters > 3) return;
    } else this.shatters = 0;
    this.lastShatter = t;
    const att = Math.max(0.15, 1 - dist / 900);
    const v = (0.12 + 0.25 * k) * att;
    switch (kind) {
      case 'glass': {
        this.burst(o, t, 1.1 + k * 1.5, v, 'highpass', 9000, 3500, 0.001);
        for (let i = 0; i < 8; i++) {
          const f = 2500 + Math.random() * 4500;
          this.tone(o, 'sine', f, f, t + Math.random() * (0.6 + k * 2), 0.001, 0.12 + Math.random() * 0.2, v * 0.25);
        }
        this.tone(o, 'sine', 120, 50, t, 0.004, 0.5, v * 0.6);
        break;
      }
      case 'marble': {
        this.burst(o, t, 0.4, v * 1.3, 'bandpass', 1400, 300, 0.001);
        this.burst(o, t + 0.05, 1.4 + k, v, 'lowpass', 900, 60, 0.02);
        this.tone(o, 'sine', 80, 32, t, 0.005, 1.2, v * 0.9);
        break;
      }
      case 'ice': {
        this.burst(o, t, 0.08, v * 1.4, 'highpass', 4000, 3000, 0.001);
        this.burst(o, t + 0.04, 0.9, v * 0.6, 'bandpass', 5000, 1200, 0.01);
        this.burst(o, t + 0.1, 1.6, v * 0.35, 'highpass', 6000, 6000, 0.3);
        this.tone(o, 'sine', 160, 60, t, 0.003, 0.4, v * 0.5);
        break;
      }
      case 'gold': {
        this.tone(o, 'triangle', 660, 640, t, 0.001, 0.9, v * 0.5);
        this.tone(o, 'triangle', 990, 980, t, 0.001, 0.7, v * 0.35);
        this.burst(o, t, 0.25, v * 0.7, 'bandpass', 3000, 1500, 0.001);
        // the coin rain
        const n = 10 + Math.round(k * 16);
        for (let i = 0; i < n; i++) {
          const f = 3200 + Math.random() * 2600;
          const at = t + 0.25 + Math.random() * (1.2 + k * 1.5);
          this.tone(o, 'sine', f, f * 0.995, at, 0.001, 0.25, v * 0.18);
          this.tone(o, 'sine', f * 1.51, f * 1.5, at, 0.001, 0.15, v * 0.08);
        }
        break;
      }
    }
  }

  /** Gold over the threshold but not yet burst: a dull clang. */
  dent(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'triangle', 520, 480, t, 0.001, 0.6, 0.12);
    this.burst(o, t, 0.12, 0.1, 'bandpass', 1800, 900, 0.001);
  }

  /** The thaw: the crust crackles, then peels off. */
  thaw(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    for (let i = 0; i < 6; i++) this.burst(o, t + i * 0.06 + Math.random() * 0.04, 0.05, 0.08, 'highpass', 3500, 2500, 0.001);
    this.burst(o, t + 0.4, 0.7, 0.16, 'highpass', 5000, 1500, 0.002);
    this.tone(o, 'sine', 300, 90, t + 0.4, 0.004, 0.5, 0.12);
  }

  /** Midas: a bright "ting" + shimmer when something turns to gold. */
  midas(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 1760, 1760, t, 0.002, 0.9, 0.08);
    this.tone(o, 'sine', 2637, 2637, t + 0.05, 0.002, 0.8, 0.05);
    this.tone(o, 'sine', 3520, 3520, t + 0.1, 0.002, 0.6, 0.035);
  }

  dispose(): void {
    this.noise = null;
  }
}
