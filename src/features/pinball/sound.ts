import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N06 · Pinball Valley sounds (WebAudio, no assets, silent until audio runs): rubber flipper thunks, bumper chimes
 * in C major, the plunger spring, the ramp rattle, an original 8-note jackpot jingle, the drain slide, the tilt buzzer
 * and steel groans for the collapse. Every voice is a short-lived node graph (nothing loops).
 */
const MAJOR = [523.25, 659.25, 783.99, 1046.5, 1318.5];

export class PinballSound {
  private chimeI = 0;
  constructor(private ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    return audioOut(this.ctx);
  }

  private tone(f0: number, f1: number, dur: number, type: OscillatorType, gain: number, delay = 0): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005 + delay;
    const osc = ac.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    osc.connect(g);
    g.connect(dest);
    osc.start(t);
    osc.stop(t + dur + 0.05);
  }

  private noise(dur: number, freq: number, q: number, gain: number, type: BiquadFilterType = 'bandpass', delay = 0, f1 = freq): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005 + delay;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const bp = ac.createBiquadFilter();
    bp.type = type;
    bp.frequency.setValueAtTime(freq, t);
    bp.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    bp.Q.value = q;
    const g = ac.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    src.connect(bp);
    bp.connect(g);
    g.connect(dest);
    src.start(t, Math.random() * 1.5);
    src.stop(t + dur + 0.05);
  }

  flipper(k = 1): void {
    this.tone(140, 55, 0.18, 'sine', 0.5 * k);
    this.noise(0.08, 900, 1.2, 0.25 * k);
  }

  bumper(): void {
    const f = MAJOR[this.chimeI++ % MAJOR.length];
    this.tone(f, f, 0.45, 'triangle', 0.22);
    this.tone(f * 2, f * 2, 0.25, 'sine', 0.08);
    this.noise(0.06, 2400, 2, 0.18);
  }

  sling(): void {
    this.tone(320, 120, 0.12, 'square', 0.12);
    this.noise(0.05, 1500, 1, 0.2);
  }

  target(): void {
    this.tone(220, 180, 0.16, 'square', 0.12);
    this.noise(0.12, 600, 1, 0.3);
  }

  spinner(): void {
    this.tone(1800, 1700, 0.03, 'square', 0.05);
  }

  plunger(power: number): void {
    this.noise(0.35, 400, 0.8, 0.35 * (0.5 + power), 'bandpass', 0, 3000);
    this.tone(90, 40, 0.3, 'sine', 0.5 * (0.4 + power));
  }

  ramp(): void {
    for (let i = 0; i < 6; i++) this.noise(0.05, 2000 + i * 300, 4, 0.1, 'bandpass', i * 0.05);
    this.tone(784, 1046, 0.3, 'triangle', 0.15, 0.1);
  }

  loop(): void {
    this.tone(392, 1568, 0.6, 'triangle', 0.18);
  }

  /** An original 8-note fanfare (C-E-G-C · B-G-E-G) with a sparkle on top. */
  jackpot(): void {
    const n = [523.25, 659.25, 783.99, 1046.5, 987.77, 783.99, 659.25, 1567.98];
    n.forEach((f, i) => this.tone(f, f, i === 7 ? 0.9 : 0.16, 'square', 0.1, i * 0.11));
    n.forEach((f, i) => this.tone(f / 2, f / 2, 0.16, 'triangle', 0.12, i * 0.11));
    this.noise(1.2, 6000, 2, 0.06, 'highpass', 0.8);
  }

  drain(): void {
    this.tone(660, 90, 1.1, 'sawtooth', 0.09);
  }

  saved(): void {
    this.tone(523, 1046, 0.25, 'triangle', 0.14);
    this.tone(784, 1568, 0.25, 'triangle', 0.1, 0.12);
  }

  nudge(): void {
    this.tone(70, 40, 0.25, 'sine', 0.5);
    this.noise(0.18, 300, 0.7, 0.3, 'lowpass');
  }

  tilt(): void {
    for (let i = 0; i < 3; i++) this.tone(110, 108, 0.35, 'square', 0.14, i * 0.45);
  }

  /** Steel groan (collapse, joints snapping). */
  groan(k = 1): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    const f = 55 + Math.random() * 30;
    osc.frequency.setValueAtTime(f, t);
    osc.frequency.linearRampToValueAtTime(f * 0.55, t + 2.2);
    const lfo = ac.createOscillator();
    lfo.frequency.value = 7 + Math.random() * 5;
    const lg = ac.createGain();
    lg.gain.value = 9;
    lfo.connect(lg);
    lg.connect(osc.frequency);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 380;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.28 * k, t + 0.3);
    g.gain.exponentialRampToValueAtTime(0.001, t + 2.4);
    osc.connect(lp);
    lp.connect(g);
    g.connect(dest);
    osc.start(t);
    lfo.start(t);
    osc.stop(t + 2.5);
    lfo.stop(t + 2.5);
    this.noise(0.6, 180, 0.6, 0.35 * k, 'lowpass');
  }

  crash(): void {
    this.noise(0.4, 500, 0.7, 0.4, 'lowpass');
    this.tone(60, 30, 0.4, 'sine', 0.4);
  }
}
