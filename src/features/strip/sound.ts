import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

/**
 * T5-N04 · strip sounds: a tiny synth on the game's AudioContext (TODO(F11): the audio lane may take these over):
 * reel clacks, the reel stop thunk, the jackpot fanfare, the losing horn, countdown beeps, the coin rain shimmer.
 */

const _v = new THREE.Vector3();

export class StripSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 0.6);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.8;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Distance gain (ref m) of a LOCAL point. */
  private gainAt(p: THREE.Vector3 | null, ref: number): number {
    if (!p) return 1;
    const d = _v.copy(p).sub(this.ctx.engine.camera.position).length();
    return ref / (ref + d);
  }

  private tone(freq: number, dur: number, gain: number, type: OscillatorType, delay = 0, slide = 0): void {
    const ac = this.ac!;
    if (this.voices > 16 || gain < 0.003) return;
    this.voices++;
    const t = ac.currentTime + delay;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (slide) o.frequency.exponentialRampToValueAtTime(Math.max(20, freq * slide), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    o.connect(g);
    g.connect(this.out!);
    o.start(t);
    o.stop(t + dur + 0.05);
    o.onended = () => {
      this.voices--;
      g.disconnect();
    };
  }

  private click(gain: number, freq: number, dur = 0.05, delay = 0): void {
    const ac = this.ac!;
    if (this.voices > 16 || gain < 0.003 || !this.noise) return;
    this.voices++;
    const t = ac.currentTime + delay;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = freq;
    f.Q.value = 3;
    const g = ac.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0008, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(this.out!);
    src.start(t, Math.random() * 0.3, dur + 0.02);
    src.onended = () => {
      this.voices--;
      g.disconnect();
    };
  }

  clack(p: THREE.Vector3 | null): void {
    if (!this.ready()) return;
    this.click(0.5 * this.gainAt(p, 120), 1800 + Math.random() * 400);
  }

  thunk(p: THREE.Vector3 | null): void {
    if (!this.ready()) return;
    const k = this.gainAt(p, 150);
    this.tone(90, 0.35, 0.6 * k, 'sine', 0, 0.5);
    this.click(0.7 * k, 600, 0.12);
  }

  fanfare(p: THREE.Vector3 | null): void {
    if (!this.ready()) return;
    const k = this.gainAt(p, 300);
    const notes = [523, 659, 784, 1047, 784, 1047, 1319];
    notes.forEach((f, i) => {
      this.tone(f, 0.28, 0.22 * k, 'square', i * 0.11);
      this.tone(f * 2, 0.2, 0.07 * k, 'sine', i * 0.11);
    });
    for (let i = 0; i < 18; i++) this.tone(2000 + Math.random() * 3000, 0.12, 0.05 * k, 'triangle', 0.8 + i * 0.07);
  }

  sadHorn(p: THREE.Vector3 | null): void {
    if (!this.ready()) return;
    const k = this.gainAt(p, 300);
    [392, 370, 349, 330].forEach((f, i) => this.tone(f, i === 3 ? 1.1 : 0.4, 0.22 * k, 'sawtooth', i * 0.42, i === 3 ? 0.85 : 1));
  }

  beep(last: boolean): void {
    if (!this.ready()) return;
    this.tone(last ? 1320 : 880, last ? 0.6 : 0.16, 0.18, 'square');
  }

  coins(p: THREE.Vector3 | null, n: number): void {
    if (!this.ready()) return;
    const k = this.gainAt(p, 80);
    for (let i = 0; i < Math.min(6, n); i++) this.tone(3000 + Math.random() * 2500, 0.08, 0.05 * k, 'triangle', Math.random() * 0.15);
  }
}
