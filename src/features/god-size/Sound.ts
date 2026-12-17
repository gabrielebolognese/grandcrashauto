import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N10 · size ray sounds, synthesized through the game's AudioContext + sfx bus: the zap, a rising "wub-wub" for a
 * grow (pitch ∝ log s), a falling one for a shrink, the tiny pip of a pop, the dull thunk of a rooted fizzle, a deep
 * creak while something ≥ ×8 settles, the continuous whine while 5 is held, and the giant's landing boom.
 */
export class SizeSound {
  private noise: AudioBuffer | null = null;
  private whine: { osc: OscillatorNode; lfo: OscillatorNode; g: GainNode } | null = null;
  private lastCreak = 0;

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
    let s = 4721;
    for (let i = 0; i < len; i++) {
      s = (s * 16807) % 2147483647;
      d[i] = (s / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  private tone(o: Out, type: OscillatorType, f0: number, f1: number, t0: number, att: number, dur: number, vol: number, wobble = 0): void {
    const { ac, dest } = o;
    const osc = ac.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t0);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    let lfo: OscillatorNode | null = null;
    if (wobble > 0) {
      // the "wub": amplitude wobble
      lfo = ac.createOscillator();
      lfo.frequency.setValueAtTime(wobble, t0);
      const lg = ac.createGain();
      lg.gain.setValueAtTime(vol * 0.8, t0);
      lfo.connect(lg).connect(g.gain);
      lfo.start(t0);
      lfo.stop(t0 + dur + 0.05);
    }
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

  /** The ray itself + the size change. s = the new scale (pitch follows log2 s), grow = up, else down. */
  zap(grow: boolean, s: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const l = Math.log2(Math.max(0.02, s));
    this.burst(o, t, 0.18, 0.12, 'bandpass', 5200, 1800, 0.002);
    this.tone(o, 'sawtooth', 1400, grow ? 2400 : 600, t, 0.004, 0.16, 0.05);
    const base = 140 * Math.pow(2, -l * 0.25);
    if (grow) this.tone(o, 'triangle', base, base * 2.2, t + 0.05, 0.03, 0.9, 0.22, 7);
    else this.tone(o, 'triangle', base * 2.4, base * 0.9, t + 0.05, 0.03, 0.8, 0.2, 9);
  }

  pop(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 2600, 4200, t, 0.002, 0.09, 0.12);
    this.burst(o, t, 0.12, 0.08, 'highpass', 5000, 8000, 0.001);
  }

  fizzle(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 120, 55, t, 0.004, 0.25, 0.3);
    this.burst(o, t, 0.35, 0.12, 'bandpass', 3000, 900, 0.002);
  }

  creak(k: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    if (t - this.lastCreak < 0.9) return;
    this.lastCreak = t;
    this.tone(o, 'sawtooth', 46 + Math.random() * 10, 34, t, 0.2, 1.1, 0.06 * Math.min(1, k), 13);
    this.burst(o, t, 1, 0.05 * Math.min(1, k), 'lowpass', 400, 140, 0.25);
  }

  boom(k: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const v = Math.min(1, 0.3 + k * 0.5);
    this.tone(o, 'sine', 70, 24, t, 0.004, 1.6, 0.6 * v);
    this.burst(o, t, 1.4, 0.4 * v, 'lowpass', 1200, 60, 0.003);
  }

  /** The continuous whine while 5 / POWER is held on a target (s = the target's scale, 0 = stop). */
  hold(on: boolean, s: number, grow: boolean): void {
    const o = this.out();
    if (!on || !o) {
      if (this.whine) {
        const w = this.whine;
        this.whine = null;
        try {
          const t = w.g.context.currentTime;
          w.g.gain.cancelScheduledValues(t);
          w.g.gain.setTargetAtTime(0.0001, t, 0.06);
          w.osc.stop(t + 0.3);
          w.lfo.stop(t + 0.3);
        } catch {
          /* already stopped */
        }
      }
      return;
    }
    const { ac, dest } = o;
    const t = ac.currentTime;
    if (!this.whine) {
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.setTargetAtTime(0.05, t, 0.08);
      const lfo = ac.createOscillator();
      lfo.frequency.setValueAtTime(11, t);
      const lg = ac.createGain();
      lg.gain.setValueAtTime(18, t);
      lfo.connect(lg).connect(osc.frequency);
      osc.connect(g).connect(dest);
      osc.start(t);
      lfo.start(t);
      this.whine = { osc, lfo, g };
    }
    const l = Math.log2(Math.max(0.02, s));
    const f = Math.max(60, Math.min(2400, 320 * Math.pow(2, (grow ? 1 : -1) * Math.abs(l) * 0.35)));
    this.whine.osc.frequency.setTargetAtTime(f, t, 0.05);
  }

  dispose(): void {
    this.hold(false, 1, true);
    this.noise = null;
  }
}
