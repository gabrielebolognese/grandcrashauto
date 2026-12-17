import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N08 · stasis sounds, synthesized through the game's AudioContext + sfx bus: the drop (a deep glassy whoomp that
 * stops dead), the "tock" of a hit loading a frozen thing, the swallowed fireball (a low swell), the clock tick while
 * the camera is inside a dome, the reversed-cymbal SUCK before a pop and the pop itself (shatter + boom).
 */
export class StasisSound {
  private noise: AudioBuffer | null = null;
  private lastTock = 0;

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
    let s = 9137;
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

  drop(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 220, 38, t, 0.01, 0.55, 0.35);
    this.burst(o, t, 0.35, 0.12, 'bandpass', 4200, 600, 0.01);
    this.tone(o, 'triangle', 1760, 1760, t + 0.05, 0.002, 0.5, 0.05);
    this.tone(o, 'triangle', 2637, 2637, t + 0.09, 0.002, 0.6, 0.035);
  }

  tock(k: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    if (t - this.lastTock < 0.06) return;
    this.lastTock = t;
    const f = 700 + 500 * Math.min(1, k);
    this.tone(o, 'sine', f, f * 0.7, t, 0.002, 0.12, 0.09);
    this.burst(o, t, 0.04, 0.05, 'highpass', 3000, 2000, 0.001);
  }

  swallow(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 48, 70, t, 0.25, 1.2, 0.3);
    this.burst(o, t, 0.9, 0.08, 'lowpass', 300, 1200, 0.3);
  }

  tick(k: number): void {
    const o = this.out();
    if (!o || k < 0.05) return;
    const t = o.ac.currentTime;
    this.tone(o, 'square', 2400, 2200, t, 0.001, 0.025, 0.018 * k);
  }

  suck(seconds: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const s = Math.max(0.15, seconds);
    // reversed cymbal: noise swelling up, the filter opening, cut dead at the pop
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const f = ac.createBiquadFilter();
    f.type = 'highpass';
    f.frequency.setValueAtTime(9000, t);
    f.frequency.exponentialRampToValueAtTime(1800, t + s);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.28, t + s);
    g.gain.linearRampToValueAtTime(0.0001, t + s + 0.02);
    src.connect(f).connect(g).connect(dest);
    src.start(t, Math.random());
    src.stop(t + s + 0.05);
    this.tone(o, 'sine', 30, 90, t, s * 0.9, s, 0.22);
  }

  pop(big: boolean): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    // the shell shatters (glass), then time crashes back in (a low boom)
    this.burst(o, t, 0.5, 0.25, 'highpass', 6000, 2500, 0.001);
    this.tone(o, 'triangle', 3520, 1760, t, 0.001, 0.35, 0.06);
    this.tone(o, 'triangle', 4186, 2093, t + 0.03, 0.001, 0.3, 0.05);
    this.tone(o, 'sine', big ? 90 : 140, 28, t, 0.005, big ? 1.4 : 0.7, big ? 0.55 : 0.32);
    this.burst(o, t, big ? 1.2 : 0.6, big ? 0.35 : 0.2, 'lowpass', 1800, 80, 0.004);
  }

  dispose(): void {
    this.noise = null;
  }
}
