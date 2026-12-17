import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N17 · clipboard sounds through the game's AudioContext + sfx bus: the scanner hum (a rising sweep with a digital
 * chirp per slice), the copy "lift" (airy shimmer), the paste whoosh + low thunk, a crunch when something rams a paste
 * and the rubble roar of a landing (by mass and speed, attenuated by distance).
 */
export class ClipSound {
  private noise: AudioBuffer | null = null;
  private lastCrunch = 0;
  private lastRubble = 0;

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
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(dest);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }

  private burst(o: Out, t0: number, dur: number, vol: number, type: BiquadFilterType, f0: number, f1: number, att = 0.004): void {
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(f0, t0);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f).connect(g).connect(dest);
    src.start(t0, Math.random() * 1.5);
    src.stop(t0 + dur + 0.05);
  }

  /** The scanner sweep (dur s). */
  scan(dur: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const d = Math.max(0.6, Math.min(4, dur));
    this.tone(o, 'sawtooth', 180, 720, t, 0.05, d, 0.035);
    this.tone(o, 'sine', 900, 2400, t, 0.02, d, 0.03);
    for (let i = 0; i < 6; i++) this.tone(o, 'square', 1400 + i * 180, 1500 + i * 180, t + (d * i) / 6, 0.005, 0.05, 0.02);
  }

  /** Copied: an airy lift. */
  lift(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, t, 0.9, 0.12, 'bandpass', 1800, 5200, 0.05);
    this.tone(o, 'triangle', 660, 1320, t, 0.02, 0.5, 0.06);
    this.tone(o, 'triangle', 990, 1980, t + 0.08, 0.02, 0.45, 0.05);
  }

  /** Paste: whoosh + thunk (k = 0..1 size). */
  paste(k: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, t, 0.55, 0.18 + 0.15 * k, 'lowpass', 3000, 200, 0.06);
    this.tone(o, 'sine', 120 - 60 * k, 38, t + 0.05, 0.01, 0.45 + 0.4 * k, 0.25 + 0.2 * k);
    this.tone(o, 'sine', 1600, 3200, t, 0.01, 0.25, 0.03);
  }

  private gainAt(at: THREE.Vector3, listener: THREE.Vector3, ref: number): number {
    const d = Math.sqrt((at.x - listener.x) ** 2 + (at.y - listener.y) ** 2 + (at.z - listener.z) ** 2);
    return ref / (ref + d);
  }

  /** Something rammed a paste (k 0..1). */
  crunch(k: number, at: THREE.Vector3, listener: THREE.Vector3): void {
    const o = this.out();
    if (!o) return;
    const now = o.ac.currentTime;
    if (now - this.lastCrunch < 0.08) return;
    this.lastCrunch = now;
    const g = this.gainAt(at, listener, 60);
    if (g < 0.03) return;
    this.burst(o, now, 0.35 + 0.3 * k, (0.2 + 0.4 * k) * g, 'lowpass', 2400, 300);
    this.tone(o, 'square', 90, 45, now, 0.004, 0.2, 0.08 * g);
  }

  /** A landing: rubble roar (mass k 0..1, speed s 0..1). */
  rubble(k: number, s: number, at: THREE.Vector3, listener: THREE.Vector3): void {
    const o = this.out();
    if (!o) return;
    const now = o.ac.currentTime;
    if (now - this.lastRubble < 0.12) return;
    this.lastRubble = now;
    const g = this.gainAt(at, listener, 250 + 600 * k);
    if (g < 0.03) return;
    const dur = 1.2 + 2.8 * k;
    this.burst(o, now, dur, (0.25 + 0.45 * k) * g * (0.5 + 0.5 * s), 'lowpass', 900 + 1600 * s, 60, 0.02);
    this.tone(o, 'sine', 70, 24, now, 0.01, 0.8 + k, (0.3 + 0.4 * k) * g);
    for (let i = 0; i < 5; i++) this.burst(o, now + 0.15 + Math.random() * dur * 0.6, 0.18, 0.12 * g, 'bandpass', 1800 + Math.random() * 1500, 500);
  }

  dispose(): void {
    this.noise = null;
  }
}
