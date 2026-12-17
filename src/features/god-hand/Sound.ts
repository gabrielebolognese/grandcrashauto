import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * T2-N04 · Hand of God sounds, synthesized through the game's AudioContext + sfx bus (volume settings apply; silent
 * when audio is not running): the arrival choir (a soft open-fifth chord swelling in), grab creak, throw whoosh,
 * slap / punch thump, press rumble, the clap's crack + sub boom.
 */
export class HandSound {
  private noise: AudioBuffer | null = null;
  private rumble: { g: GainNode; src: AudioBufferSourceNode } | null = null;

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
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

  private tone(o: { ac: AudioContext; dest: AudioNode }, type: OscillatorType, f0: number, f1: number, t0: number, att: number, dur: number, vol: number): void {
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

  private burst(o: { ac: AudioContext; dest: AudioNode }, t0: number, dur: number, vol: number, type: BiquadFilterType, f0: number, f1: number, att = 0.005): void {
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
    src.start(t0, Math.random() * 0.5);
    src.stop(t0 + dur + 0.05);
  }

  /** The clouds part: a choir-like open chord swelling over ~1.5 s. */
  choir(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const notes = [220, 329.6, 440, 554.4, 659.3];
    for (let i = 0; i < notes.length; i++) {
      this.tone(o, 'sine', notes[i], notes[i], t + i * 0.06, 0.7, 2.6, 0.05);
      this.tone(o, 'triangle', notes[i] * 1.004, notes[i] * 1.004, t + i * 0.06, 0.9, 2.4, 0.025);
    }
    this.burst(o, t, 2.2, 0.05, 'bandpass', 1800, 900, 0.8);
  }

  grab(heavy: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 90 - heavy * 40, 45, t, 0.01, 0.35, 0.35);
    this.burst(o, t, 0.25, 0.18, 'lowpass', 900, 200);
  }

  whoosh(speed: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const k = Math.min(1, speed / 150);
    this.burst(o, t, 0.5 + k * 0.4, 0.15 + k * 0.25, 'bandpass', 400 + k * 900, 2400, 0.08);
  }

  thump(big: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 70, 28, t, 0.005, 0.7 + big * 0.5, 0.6);
    this.burst(o, t, 0.6 + big * 0.4, 0.35, 'lowpass', 1200, 80);
  }

  flick(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, t, 0.09, 0.35, 'highpass', 2500, 1200);
    this.tone(o, 'sine', 300, 120, t, 0.003, 0.15, 0.25);
  }

  clap(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, t, 0.18, 0.9, 'highpass', 1400, 600, 0.002);
    this.burst(o, t + 0.01, 2.4, 0.5, 'lowpass', 800, 40, 0.01);
    this.tone(o, 'sine', 55, 22, t, 0.004, 1.8, 0.8);
  }

  /** N04-b crown twist: stone grinding against stone (s seconds), then the crack when it comes free. */
  grind(s: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, t, s, 0.45, 'lowpass', 220, 520, 0.15);
    this.burst(o, t + 0.05, s * 0.9, 0.22, 'bandpass', 1300, 380, 0.2);
    this.tone(o, 'sawtooth', 38, 62, t, 0.2, s, 0.12);
  }

  crack(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, t, 0.25, 0.8, 'highpass', 1800, 500, 0.002);
    this.burst(o, t + 0.02, 1.6, 0.45, 'lowpass', 900, 60, 0.01);
    this.tone(o, 'sine', 62, 24, t, 0.004, 1.2, 0.6);
  }

  /** N04-b clap crush: metal folding into a ball (k = how many). */
  crunch(k: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const n = Math.min(4, Math.max(1, k));
    for (let i = 0; i < n; i++) {
      const d = i * 0.045 + Math.random() * 0.02;
      this.burst(o, t + d, 0.22, 0.35, 'bandpass', 2400 - i * 300, 700, 0.003);
      this.tone(o, 'square', 180 + Math.random() * 80, 60, t + d, 0.003, 0.18, 0.06);
    }
  }

  /** Press: a grinding rumble while held (call with false to stop). */
  press(on: boolean): void {
    const o = this.out();
    if (!on || !o) {
      const r = this.rumble;
      this.rumble = null;
      if (r && o) {
        r.g.gain.setTargetAtTime(0.0001, o.ac.currentTime, 0.15);
        r.src.stop(o.ac.currentTime + 0.6);
      } else if (r) {
        try {
          r.src.stop();
        } catch {
          /* already stopped */
        }
      }
      return;
    }
    if (this.rumble) return;
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 160;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, ac.currentTime);
    g.gain.setTargetAtTime(0.45, ac.currentTime, 0.2);
    src.connect(f).connect(g).connect(dest);
    src.start();
    this.rumble = { g, src };
  }

  dispose(): void {
    this.press(false);
  }
}
