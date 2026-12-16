import type { GameContext } from '../../game/contracts';
import { GG } from './config';

/**
 * X07 · the gravity gun's tiny synth on the game's AudioContext (no assets): a two-oscillator HUM that rises with the
 * charge and wobbles with the held mass, a THUNK on grab, a WHOOSH on throw and a sonic CRACK for charged throws.
 * F11 may replace it (events gravitygun.grab / gravitygun.throw).
 */
export class GravitySound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private hum: { a: OscillatorNode; b: OscillatorNode; lfo: OscillatorNode; lfoG: GainNode; f: BiquadFilterNode; g: GainNode } | null = null;
  private lastLevel = -1;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 0.8);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.hum = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * GG.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** level 0..1 (0 = silent), charge 0..1, heavy 0..1 (deeper, slower wobble). Cheap to call every frame. */
  humTo(level: number, charge: number, heavy: number): void {
    if (level <= 0 && !this.hum) return;
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.hum) {
      const a = ac.createOscillator();
      a.type = 'sawtooth';
      const b = ac.createOscillator();
      b.type = 'sine';
      const lfo = ac.createOscillator();
      lfo.type = 'sine';
      const lfoG = ac.createGain();
      const f = ac.createBiquadFilter();
      f.type = 'lowpass';
      f.Q.value = 5;
      const g = ac.createGain();
      g.gain.value = 0;
      lfo.connect(lfoG);
      lfoG.connect(f.frequency);
      a.connect(f);
      b.connect(f);
      f.connect(g);
      g.connect(this.out!);
      a.start();
      b.start();
      lfo.start();
      this.hum = { a, b, lfo, lfoG, f, g };
    }
    const t = ac.currentTime;
    const h = this.hum;
    const base = 62 - heavy * 22 + charge * 70;
    h.a.frequency.setTargetAtTime(base, t, 0.08);
    h.b.frequency.setTargetAtTime(base * 2.01 + charge * 60, t, 0.08);
    h.lfo.frequency.setTargetAtTime(5 - heavy * 3 + charge * 9, t, 0.1);
    h.lfoG.gain.setTargetAtTime(120 + charge * 300, t, 0.1);
    h.f.frequency.setTargetAtTime(380 + charge * 1400 + level * 200, t, 0.06);
    if (Math.abs(level - this.lastLevel) > 0.01) {
      this.lastLevel = level;
      h.g.gain.setTargetAtTime(level * 0.32, t, 0.05);
    }
  }

  private burst(t: number, dur: number, type: BiquadFilterType, f0: number, f1: number, q: number, peak: number): void {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(this.out!);
    src.start(t, Math.random() * 0.2, dur + 0.05);
  }

  private tone(t: number, dur: number, f0: number, f1: number, peak: number, type: OscillatorType = 'sine'): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    g.connect(this.out!);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  grab(heavy: number): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime;
    this.tone(t, 0.35, 180 - heavy * 90, 60, 0.7);
    this.tone(t, 0.18, 900, 1600, 0.12, 'triangle');
    this.burst(t, 0.25, 'bandpass', 2400, 600, 3, 0.25);
  }

  /** power 0..1 (charge). */
  throw(power: number): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime;
    this.burst(t, 0.45 + power * 0.3, 'bandpass', 600, 3800, 1.6, 0.5 + power * 0.3);
    this.tone(t, 0.3, 220 + power * 200, 50, 0.6);
    if (power > 0.9) {
      // the sonic crack: a hard click, a split-second high snap, a low rolling boom
      this.burst(t + 0.02, 0.06, 'highpass', 3000, 2500, 0.7, 1);
      this.burst(t + 0.05, 1.4, 'lowpass', 900, 60, 0.8, 0.9);
      this.tone(t + 0.04, 1.1, 70, 28, 0.9);
    }
  }

  drop(): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime;
    this.tone(t, 0.28, 300, 90, 0.25, 'triangle');
  }

  /** X07-b: something torn out of the ground — roots (wood creak + soil) or a post out of the pavement (metal). */
  rip(wood: boolean, heavy: number): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime;
    if (wood) {
      // fibres snapping: a crackle of short clicks, a groaning creak, the soil letting go
      for (let k = 0; k < 7; k++) this.burst(t + k * 0.045 + Math.random() * 0.03, 0.05, 'bandpass', 1800 + Math.random() * 1400, 900, 4, 0.35);
      this.tone(t, 0.7, 140 + Math.random() * 30, 70, 0.35, 'sawtooth');
      this.burst(t + 0.1, 0.9, 'lowpass', 700, 90, 0.7, 0.55 + heavy * 0.3);
    } else {
      this.burst(t, 0.12, 'highpass', 2600, 1800, 1, 0.6);
      this.tone(t, 0.5, 620, 240, 0.25, 'square');
      this.burst(t + 0.04, 0.6, 'lowpass', 1200, 120, 0.8, 0.45);
    }
  }

  fizz(): void {
    if (!this.ready()) return;
    const t = this.ac!.currentTime;
    this.burst(t, 0.2, 'highpass', 4000, 1200, 1, 0.18);
  }

  dispose(): void {
    try {
      const h = this.hum;
      if (h) {
        h.a.stop();
        h.b.stop();
        h.lfo.stop();
        h.g.disconnect();
      }
      this.out?.disconnect();
    } catch {
      /* gone */
    }
    this.hum = null;
  }
}
