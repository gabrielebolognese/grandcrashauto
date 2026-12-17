import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { TC } from './config';

/**
 * B21 · the giant room's sounds: one-shots on the game's AudioContext (the private `ctx.audio.ac` other T4 synths use),
 * all from one looping noise buffer + oscillators. Every one-shot arrives d / 343 s late (≤ 4 s), duller and quieter
 * with distance (air absorption):
 *  - clack: a giant domino tile hitting the next: a woody knock pitched down by size + a low body thump (a line of
 *    them = the slow thunder of clacks);
 *  - boom: a kilometre of wood landing on the floor (low rumble + crack);
 *  - chime: a struck bell (4 partials) — the grandfather clock's hours, a falling clock's last clang;
 *  - shatter: porcelain / glass bursting (hiss + bright pings); whoosh: a card fluttering by; crunch: a toy car crushed;
 *  - tick: the slow deep tick of a giant clock.
 * TODO(F11): the audio lane may take these over (same calls).
 */

const _rel = new THREE.Vector3();

export class TableSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private recent = 0;
  private recentT = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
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
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume * TC.soundVolume;
    return true;
  }

  /** Distance from the listener (camera) to a LOCAL point. */
  private dist(p: THREE.Vector3): number {
    return _rel.subVectors(p, this.ctx.engine.camera.position).length();
  }

  /** Common chain: [delay by distance] → lowpass (air) → gain → out. Returns the input node + start time, or null. */
  private chain(p: THREE.Vector3, loud: number, reach: number): { input: AudioNode; t: number; g: GainNode } | null {
    if (!this.ready()) return null;
    const d = this.dist(p);
    if (d > reach) return null;
    // throttle bursts (a collapse of 40 cards must not open 40 voices in one frame)
    const now = performance.now();
    if (now - this.recentT > 250) {
      this.recentT = now;
      this.recent = 0;
    }
    if (++this.recent > 6) return null;
    const ac = this.ac!;
    const t = ac.currentTime + Math.min(4, d / 343);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = Math.max(300, 9000 / (1 + d / 900));
    const g = ac.createGain();
    g.gain.value = loud * Math.min(1, 700 / (d + 250));
    lp.connect(g);
    g.connect(this.out!);
    return { input: lp, t, g };
  }

  private noiseSrc(t: number, dur: number): AudioBufferSourceNode {
    const ac = this.ac!;
    const s = ac.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    s.start(t, Math.random() * 1.5);
    s.stop(t + dur);
    return s;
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
    const s = this.noiseSrc(t, attack + decay + 0.05);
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

  /** A giant domino / wooden knock (size m: 120 for a domino). */
  clack(p: THREE.Vector3, size = 120): void {
    const c = this.chain(p, 1, 9000);
    if (!c) return;
    const k = Math.pow(120 / Math.max(20, size), 0.35);
    this.band(c.input, c.t, 'bandpass', 420 * k, 5, 0.9, 0.003, 0.28);
    this.osc(c.input, c.t, 'sine', 110 * k, 70 * k, 0.8, 0.004, 0.45);
    this.osc(c.input, c.t + 0.01, 'sine', 48, 34, 0.7, 0.01, 0.9);
    // the room answers: a soft late slap
    this.band(c.input, c.t + 0.18, 'bandpass', 300 * k, 3, 0.22, 0.01, 0.5);
  }

  /** A kilometre of wood (or a clock, a lamp) landing on the floor. */
  boom(p: THREE.Vector3, size = 1000): void {
    const c = this.chain(p, 1.2, 16000);
    if (!c) return;
    const big = Math.min(1.6, size / 1000);
    this.band(c.input, c.t, 'lowpass', 220, 0.7, 1.1 * big, 0.02, 2.2 + big);
    this.osc(c.input, c.t, 'sine', 44, 26, 1.0 * big, 0.02, 1.8 + big);
    this.band(c.input, c.t, 'bandpass', 900, 2, 0.5, 0.004, 0.35);
    this.band(c.input, c.t + 0.08, 'bandpass', 350, 1.5, 0.4, 0.01, 0.8);
  }

  /** A struck bell (f0 Hz). */
  chime(p: THREE.Vector3, f0 = 98, loud = 1): void {
    const c = this.chain(p, loud, 22000);
    if (!c) return;
    const parts = [1, 2.76, 5.4, 8.93];
    const amp = [0.7, 0.35, 0.18, 0.08];
    for (let i = 0; i < parts.length; i++) this.osc(c.input, c.t, 'sine', f0 * parts[i], f0 * parts[i] * 0.998, amp[i], 0.005, 4.5 / (1 + i * 0.6));
  }

  /** Porcelain / glass bursting. */
  shatter(p: THREE.Vector3, size = 200): void {
    const c = this.chain(p, 1, 9000);
    if (!c) return;
    this.band(c.input, c.t, 'highpass', 2600, 0.7, 0.8, 0.003, 0.7);
    this.band(c.input, c.t, 'lowpass', 300, 0.8, 0.6 * Math.min(1.5, size / 200), 0.01, 1.0);
    for (let i = 0; i < 7; i++) {
      const f = 2000 + Math.random() * 4500;
      this.osc(c.input, c.t + Math.random() * 0.5, 'sine', f, f * 0.97, 0.12, 0.002, 0.25 + Math.random() * 0.3);
    }
  }

  /** A card fluttering past / landing. */
  whoosh(p: THREE.Vector3): void {
    const c = this.chain(p, 0.5, 3500);
    if (!c) return;
    this.band(c.input, c.t, 'bandpass', 380, 1.2, 0.5, 0.25, 1.1, 1100);
  }

  /** A toy car crushed (plastic crunch). */
  crunch(p: THREE.Vector3): void {
    const c = this.chain(p, 1, 8000);
    if (!c) return;
    this.band(c.input, c.t, 'bandpass', 1400, 1.5, 0.9, 0.004, 0.4);
    this.band(c.input, c.t + 0.06, 'bandpass', 700, 2, 0.6, 0.004, 0.5);
    this.osc(c.input, c.t, 'square', 120, 60, 0.25, 0.003, 0.25);
    this.osc(c.input, c.t, 'sine', 55, 35, 0.8, 0.01, 0.8);
  }

  /** The slow deep tick of a giant clock (tock = the other swing, a touch lower). */
  tick(p: THREE.Vector3, tock: boolean): void {
    const c = this.chain(p, 0.8, 9000);
    if (!c) return;
    const f = tock ? 150 : 190;
    this.band(c.input, c.t, 'bandpass', f * 4, 8, 0.6, 0.002, 0.18);
    this.osc(c.input, c.t, 'triangle', f, f * 0.8, 0.5, 0.003, 0.5);
    this.osc(c.input, c.t, 'sine', 50, 40, 0.5, 0.01, 0.9);
  }

  /** A slosh / pour (coffee). */
  slosh(p: THREE.Vector3, k = 1): void {
    const c = this.chain(p, 0.9 * k, 9000);
    if (!c) return;
    this.band(c.input, c.t, 'lowpass', 500, 1, 0.9, 0.08, 2.4, 180);
    this.band(c.input, c.t + 0.15, 'bandpass', 1200, 0.8, 0.35, 0.2, 1.6, 400);
  }

  dispose(): void {
    try {
      this.out?.disconnect();
    } catch {
      /* closed */
    }
    this.out = null;
  }
}
