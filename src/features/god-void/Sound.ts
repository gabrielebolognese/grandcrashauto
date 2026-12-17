import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N16 · void sounds, synthesized through the game's AudioContext + sfx bus: the "unmaking" (a sub-bass hum with a
 * glassy shimmer while the ground dissolves), the long whistle of something falling away (pitch sliding down), the
 * rim crumble, the heal (a rising swell), the pop of ground closing under a car, the sky mouth's thunder.
 */
export class VoidSound {
  private noise: AudioBuffer | null = null;
  private lastWhistle = 0;
  private lastHum = 0;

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
    let s = 4111;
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
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(dest);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }

  private burst(o: Out, f: number, q: number, t0: number, att: number, dur: number, vol: number, type: BiquadFilterType = 'lowpass'): void {
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const flt = ac.createBiquadFilter();
    flt.type = type;
    flt.frequency.value = f;
    flt.Q.value = q;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(flt).connect(g).connect(dest);
    src.start(t0, Math.random() * 1.2);
    src.stop(t0 + dur + 0.05);
  }

  /** The ground un-making itself (size 0..1). */
  unmake(size: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    if (t - this.lastHum < 0.6) return;
    this.lastHum = t;
    const k = Math.min(1, 0.4 + size);
    this.tone(o, 'sine', 42, 28, t, 0.25, 2.4, 0.5 * k);
    this.tone(o, 'triangle', 84, 55, t, 0.3, 2.0, 0.12 * k);
    this.tone(o, 'sine', 1320, 2400, t, 0.05, 0.9, 0.035);
    this.tone(o, 'sine', 1760, 3100, t + 0.12, 0.05, 0.8, 0.025);
    this.burst(o, 380, 0.7, t, 0.3, 2.0, 0.18 * k);
  }

  /** Something drops over the lip (rate-limited). */
  whistle(near: number): void {
    const o = this.out();
    if (!o || near <= 0.02) return;
    const t = o.ac.currentTime;
    if (t - this.lastWhistle < 0.18) return;
    this.lastWhistle = t;
    const f = 900 + Math.random() * 500;
    this.tone(o, 'sine', f, f * 0.18, t, 0.08, 3.2, 0.08 * near);
    this.burst(o, 160, 0.8, t, 0.02, 0.5, 0.35 * near);
  }

  crumble(near: number): void {
    const o = this.out();
    if (!o || near <= 0.02) return;
    const t = o.ac.currentTime;
    this.burst(o, 220, 0.9, t, 0.02, 1.4, 0.4 * near);
    this.burst(o, 1400, 1.5, t + 0.05, 0.01, 0.5, 0.1 * near, 'bandpass');
  }

  heal(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 30, 70, t, 1.2, 3.0, 0.4);
    this.tone(o, 'sine', 600, 1400, t, 1.5, 3.0, 0.03);
    this.burst(o, 300, 0.7, t, 1.0, 3.0, 0.15);
  }

  pop(near: number): void {
    const o = this.out();
    if (!o || near <= 0.02) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 110, 50, t, 0.01, 0.4, 0.4 * near);
    this.burst(o, 500, 0.8, t, 0.01, 0.6, 0.3 * near);
  }

  /** The sky mouth spits something out. */
  thunder(near: number): void {
    const o = this.out();
    if (!o || near <= 0.02) return;
    const t = o.ac.currentTime;
    this.burst(o, 120, 0.7, t, 0.08, 2.5, 0.5 * near);
    this.tone(o, 'sine', 55, 30, t, 0.05, 1.8, 0.3 * near);
  }

  dispose(): void {
    this.noise = null;
  }
}
