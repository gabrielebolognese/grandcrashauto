import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { CC } from './config';

/**
 * B20 · clockwork sounds on the game's AudioContext (`ctx.audio.ac`, like the other T4 synths), from one looping noise
 * buffer + oscillators. One-shots arrive d / 343 s late (≤ 4 s), duller and quieter with distance:
 *  - tick: a metallic escapement tick (3 tempos layered by the system: 1 Hz deep, 2.5 Hz mid near machines, 5 Hz fine
 *    right next to them; low quality = the deep one only);
 *  - clank: a piston slamming its anvil (low thump + iron ring) · hiss: a steam release · whoosh: a bob sweeping by ·
 *    bell: a clock-tower bell (inharmonic partials, long ring) · groan: a drawbridge starting to move ·
 *    burst: a jammed piston blowing (hiss + crack) · crunch: something crushed · shed: teeth shearing (screech);
 *  - loops: the machine hum bed (two detuned low saws through a lowpass, gain by proximity), the overclock scream
 *    (rising whine × speed) and the runaway wheel's rumble.
 * TODO(F11): the audio lane may take these over (same calls).
 */

const _rel = new THREE.Vector3();

export class ClockSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private recent = 0;
  private recentT = 0;
  private hum: { g: GainNode; o1: OscillatorNode; o2: OscillatorNode; lp: BiquadFilterNode } | null = null;
  private scream: { g: GainNode; o1: OscillatorNode; o2: OscillatorNode } | null = null;
  private rumble: { g: GainNode; src: AudioBufferSourceNode; lp: BiquadFilterNode } | null = null;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.stopLoops();
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 2);
      const b = a.createBuffer(1, len, a.sampleRate);
      const d = b.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.noise = b;
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume * CC.soundVolume;
    return true;
  }

  private dist(p: THREE.Vector3): number {
    return _rel.subVectors(p, this.ctx.engine.camera.position).length();
  }

  private chain(p: THREE.Vector3 | null, loud: number, reach: number, limit = true): { input: AudioNode; t: number } | null {
    if (!this.ready()) return null;
    const d = p ? this.dist(p) : 0;
    if (d > reach) return null;
    if (limit) {
      const now = performance.now();
      if (now - this.recentT > 250) {
        this.recentT = now;
        this.recent = 0;
      }
      if (++this.recent > 8) return null;
    }
    const ac = this.ac!;
    const t = ac.currentTime + Math.min(4, d / 343);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = Math.max(260, 11000 / (1 + d / 700));
    const g = ac.createGain();
    g.gain.value = loud * Math.min(1, 600 / (d + 200));
    lp.connect(g);
    g.connect(this.out!);
    return { input: lp, t };
  }

  private env(g: GainNode, t: number, peak: number, attack: number, decay: number): void {
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  }

  private osc(dst: AudioNode, t: number, type: OscillatorType, f0: number, f1: number, peak: number, attack: number, decay: number): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(10, f1), t + attack + decay);
    const g = ac.createGain();
    this.env(g, t, peak, attack, decay);
    o.connect(g);
    g.connect(dst);
    o.start(t);
    o.stop(t + attack + decay + 0.05);
  }

  private band(dst: AudioNode, t: number, type: BiquadFilterType, f: number, q: number, peak: number, attack: number, decay: number, f1 = f): void {
    const ac = this.ac!;
    const s = ac.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    s.start(t, Math.random() * 1.5);
    s.stop(t + attack + decay + 0.05);
    const bp = ac.createBiquadFilter();
    bp.type = type;
    bp.frequency.setValueAtTime(f, t);
    if (f1 !== f) bp.frequency.exponentialRampToValueAtTime(f1, t + attack + decay);
    bp.Q.value = q;
    const g = ac.createGain();
    this.env(g, t, peak, attack, decay);
    s.connect(bp);
    bp.connect(g);
    g.connect(dst);
  }

  /** Escapement tick: tempo 0 deep (tock), 1 mid, 2 fine. */
  tick(tempo: number, gain: number): void {
    const c = this.chain(null, gain, 1, false);
    if (!c) return;
    const f = tempo === 0 ? 1400 : tempo === 1 ? 2600 : 4200;
    this.band(c.input, c.t, 'bandpass', f, 9, 0.5, 0.002, tempo === 0 ? 0.09 : 0.04);
    if (tempo === 0) this.osc(c.input, c.t, 'triangle', 180, 120, 0.25, 0.002, 0.08);
  }

  clank(p: THREE.Vector3, size: number): void {
    const c = this.chain(p, 1.1 * size, 3500);
    if (!c) return;
    this.osc(c.input, c.t, 'sine', 70, 34, 0.9, 0.005, 0.5);
    this.band(c.input, c.t, 'bandpass', 420, 6, 0.5, 0.003, 0.35);
    this.osc(c.input, c.t + 0.01, 'square', 610, 590, 0.07, 0.002, 0.7);
    this.band(c.input, c.t + 0.15, 'highpass', 3000, 0.7, 0.25, 0.05, 1.1, 1800);
  }

  hiss(p: THREE.Vector3, size: number): void {
    const c = this.chain(p, 0.7 * size, 1500);
    if (!c) return;
    this.band(c.input, c.t, 'highpass', 2600, 0.6, 0.4, 0.04, 0.9 + size * 0.3, 1400);
  }

  whoosh(p: THREE.Vector3, speed: number): void {
    const c = this.chain(p, Math.min(1.4, speed / 30), 900);
    if (!c) return;
    this.band(c.input, c.t, 'bandpass', 220, 1.2, 0.7, 0.35, 0.8, 700);
    this.osc(c.input, c.t, 'sine', 55, 40, 0.3, 0.3, 0.6);
  }

  bell(p: THREE.Vector3 | null, size: number): void {
    const c = this.chain(p, 1.2 * size, 16000, false);
    if (!c) return;
    const f = 140 / Math.max(0.6, size);
    const parts = [1, 2.01, 2.76, 4.07, 5.43];
    const amp = [0.55, 0.3, 0.22, 0.12, 0.08];
    for (let k = 0; k < parts.length; k++) this.osc(c.input, c.t, 'sine', f * parts[k], f * parts[k] * 0.995, amp[k], 0.004, 4.5 - k * 0.6);
    this.band(c.input, c.t, 'bandpass', f * 6, 3, 0.2, 0.002, 0.08);
  }

  groan(p: THREE.Vector3): void {
    const c = this.chain(p, 0.9, 1800);
    if (!c) return;
    this.osc(c.input, c.t, 'sawtooth', 48, 62, 0.25, 0.6, 2.8);
    this.band(c.input, c.t, 'bandpass', 300, 4, 0.2, 0.5, 2.5, 380);
  }

  burst(p: THREE.Vector3): void {
    const c = this.chain(p, 1.4, 5000);
    if (!c) return;
    this.band(c.input, c.t, 'lowpass', 900, 0.8, 1, 0.003, 0.4, 200);
    this.osc(c.input, c.t, 'sine', 90, 30, 0.9, 0.004, 0.6);
    this.band(c.input, c.t + 0.05, 'highpass', 3000, 0.6, 0.6, 0.02, 2.2, 1200);
  }

  crunch(p: THREE.Vector3): void {
    const c = this.chain(p, 1.3, 2500);
    if (!c) return;
    this.band(c.input, c.t, 'bandpass', 900, 1.5, 0.9, 0.004, 0.35, 300);
    this.osc(c.input, c.t, 'square', 140, 60, 0.3, 0.003, 0.3);
    this.band(c.input, c.t + 0.08, 'bandpass', 2400, 3, 0.4, 0.01, 0.5, 900);
  }

  shed(p: THREE.Vector3): void {
    const c = this.chain(p, 1.2, 4000);
    if (!c) return;
    this.osc(c.input, c.t, 'sawtooth', 1900, 700, 0.25, 0.01, 0.9);
    this.band(c.input, c.t, 'bandpass', 3200, 5, 0.5, 0.005, 0.6, 1800);
    this.osc(c.input, c.t + 0.04, 'sine', 80, 40, 0.6, 0.004, 0.5);
  }

  /** Machine hum bed: k 0..1 (proximity), stops at 0. */
  setHum(k: number): void {
    if (k <= 0.001) {
      if (this.hum) this.hum.g.gain.setTargetAtTime(0, this.ac!.currentTime, 0.4);
      return;
    }
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.hum) {
      const g = ac.createGain();
      g.gain.value = 0;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 240;
      const o1 = ac.createOscillator();
      o1.type = 'sawtooth';
      o1.frequency.value = 41;
      const o2 = ac.createOscillator();
      o2.type = 'sawtooth';
      o2.frequency.value = 41.6;
      o1.connect(lp);
      o2.connect(lp);
      lp.connect(g);
      g.connect(this.out!);
      o1.start();
      o2.start();
      this.hum = { g, o1, o2, lp };
    }
    this.hum.g.gain.setTargetAtTime(0.09 * k, ac.currentTime, 0.4);
  }

  /** Overclock scream: 0 = off, else the speed multiplier (1..3). */
  setScream(mul: number, near: number): void {
    if (mul <= 1.01 || near <= 0) {
      if (this.scream) {
        const s = this.scream;
        s.g.gain.setTargetAtTime(0, this.ac!.currentTime, 0.3);
      }
      return;
    }
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.scream) {
      const g = ac.createGain();
      g.gain.value = 0;
      const o1 = ac.createOscillator();
      o1.type = 'sawtooth';
      const o2 = ac.createOscillator();
      o2.type = 'square';
      o1.connect(g);
      o2.connect(g);
      g.connect(this.out!);
      o1.start();
      o2.start();
      this.scream = { g, o1, o2 };
    }
    const s = this.scream;
    s.o1.frequency.setTargetAtTime(180 * mul * mul, ac.currentTime, 0.2);
    s.o2.frequency.setTargetAtTime(271 * mul * mul + Math.sin(ac.currentTime * 7) * 20, ac.currentTime, 0.1);
    s.g.gain.setTargetAtTime(0.035 * (mul - 1) * near, ac.currentTime, 0.3);
  }

  /** Runaway wheel rumble: gain 0..1. */
  setRumble(k: number): void {
    if (k <= 0.001) {
      if (this.rumble) this.rumble.g.gain.setTargetAtTime(0, this.ac!.currentTime, 0.5);
      return;
    }
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.rumble) {
      const g = ac.createGain();
      g.gain.value = 0;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 160;
      const src = ac.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      src.connect(lp);
      lp.connect(g);
      g.connect(this.out!);
      src.start();
      this.rumble = { g, src, lp };
    }
    this.rumble.g.gain.setTargetAtTime(0.9 * k, ac.currentTime, 0.3);
  }

  private stopLoops(): void {
    try {
      if (this.hum) {
        this.hum.o1.stop();
        this.hum.o2.stop();
        this.hum.g.disconnect();
      }
      if (this.scream) {
        this.scream.o1.stop();
        this.scream.o2.stop();
        this.scream.g.disconnect();
      }
      if (this.rumble) {
        this.rumble.src.stop();
        this.rumble.g.disconnect();
      }
    } catch {
      /* already stopped */
    }
    this.hum = null;
    this.scream = null;
    this.rumble = null;
  }

  dispose(): void {
    this.stopLoops();
    try {
      this.out?.disconnect();
    } catch {
      /* gone */
    }
    this.out = null;
    this.ac = null;
  }
}
