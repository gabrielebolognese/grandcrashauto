import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N07 · portal sounds through the game's AudioContext + sfx bus: the ring opening (a rising glassy hum), the
 * crossing "vwomp" (pitch by speed), the guillotine (a metal shriek + a slam), and the infinite drop's wind + rising
 * whine (a loop that follows the speed).
 */
export class PortalSound {
  private noise: AudioBuffer | null = null;
  private last = 0;
  // the drop loop
  private wind: { src: AudioBufferSourceNode; f: BiquadFilterNode; g: GainNode; osc: OscillatorNode; og: GainNode } | null = null;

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

  open(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 90, 340, t, 0.05, 0.7, 0.22);
    this.tone(o, 'triangle', 660, 1320, t + 0.05, 0.08, 0.5, 0.05);
    this.burst(o, t, 0.6, 0.08, 'bandpass', 300, 3000, 0.08);
  }

  /** The crossing: deeper and longer for slow things, a sharp zip for fast ones. */
  vwomp(speed: number, near: boolean): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    if (t - this.last < 0.06) return;
    this.last = t;
    const k = Math.min(1, speed / 120);
    const v = near ? 1 : 0.4;
    this.tone(o, 'sine', 260 + 500 * k, 55, t, 0.01, 0.42 - 0.2 * k, 0.32 * v);
    this.burst(o, t, 0.28, 0.1 * v, 'bandpass', 900 + 2600 * k, 200, 0.004);
  }

  shut(cut: boolean): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 380, 40, t, 0.005, 0.3, 0.3);
    if (!cut) return;
    // metal shriek: two detuned saws sliding down + a bright noise rip + the slam
    this.tone(o, 'sawtooth', 2400, 900, t, 0.004, 0.55, 0.06);
    this.tone(o, 'sawtooth', 2550, 760, t, 0.004, 0.6, 0.05);
    this.burst(o, t, 0.5, 0.22, 'highpass', 5000, 1500, 0.002);
    this.burst(o, t + 0.02, 0.9, 0.3, 'lowpass', 900, 60, 0.004);
  }

  /** The infinite drop: on with a speed (m/s), off with -1. */
  drop(speed: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    if (speed < 0) {
      if (this.wind) {
        const w = this.wind;
        const t = ac.currentTime;
        w.g.gain.setTargetAtTime(0.0001, t, 0.15);
        w.og.gain.setTargetAtTime(0.0001, t, 0.15);
        w.src.stop(t + 0.8);
        w.osc.stop(t + 0.8);
        this.wind = null;
      }
      return;
    }
    if (!this.wind) {
      const src = ac.createBufferSource();
      src.buffer = this.noiseBuf(ac);
      src.loop = true;
      const f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.Q.value = 0.7;
      const g = ac.createGain();
      g.gain.value = 0.0001;
      src.connect(f).connect(g).connect(dest);
      const osc = ac.createOscillator();
      osc.type = 'sine';
      const og = ac.createGain();
      og.gain.value = 0.0001;
      osc.connect(og).connect(dest);
      src.start();
      osc.start();
      this.wind = { src, f, g, osc, og };
    }
    const w = this.wind;
    const k = Math.min(1, speed / 250);
    const t = ac.currentTime;
    w.f.frequency.setTargetAtTime(300 + 2200 * k, t, 0.1);
    w.g.gain.setTargetAtTime(0.05 + 0.25 * k, t, 0.1);
    w.osc.frequency.setTargetAtTime(180 + 900 * k * k, t, 0.15);
    w.og.gain.setTargetAtTime(0.015 + 0.05 * k, t, 0.15);
  }

  dispose(): void {
    this.drop(-1);
  }
}
