import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

const _cam = new THREE.Vector3();

/**
 * G08 · Contraption sounds, synthesized through the game's AudioContext + sfx bus (silent while audio is locked),
 * distance-attenuated from the camera and rate-limited (a 200-domino spiral is a rattle, not a wall of noise):
 * clack (dominoes / pins, pitch by size), clang (barrels), beep (crate fuse), boing (trampoline), whoosh (boost pad),
 * thump (cannon), moo (cannon cows: a sawtooth through a vowel filter, bent down).
 */
export class KitSound {
  private noise: AudioBuffer | null = null;
  private budget = 0;
  private last = 0;

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  /** Volume by distance from the camera (0 beyond `range`), and a per-second voice budget. */
  private gainAt(p: THREE.Vector3, range: number, cost = 1): number {
    const now = performance.now() / 1000;
    this.budget = Math.max(0, this.budget - (now - this.last) * 40);
    this.last = now;
    if (this.budget > 40) return 0;
    this.ctx.engine.camera.getWorldPosition(_cam);
    const d = _cam.distanceTo(p);
    if (d > range) return 0;
    this.budget += cost;
    const k = 1 - d / range;
    return k * k;
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 0.8);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 9001;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** A wooden knock: band-passed noise tick + a short body tone (bigger pieces knock lower). */
  clack(p: THREE.Vector3, size: number, pin = false): void {
    const o = this.out();
    if (!o) return;
    const v = this.gainAt(p, 220 + size * 10);
    if (v <= 0.002) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const f = Math.max(140, Math.min(2400, (pin ? 2600 : 1900) / Math.sqrt(Math.max(0.5, size))));
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    src.playbackRate.value = 0.8 + Math.random() * 0.4;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = f * (0.9 + Math.random() * 0.2);
    bp.Q.value = 6;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.5 * v, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.06 + size * 0.01);
    src.connect(bp).connect(g).connect(dest);
    src.start(t, Math.random() * 0.5);
    src.stop(t + 0.2 + size * 0.02);
    const osc = ac.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(f * 0.35, t);
    osc.frequency.exponentialRampToValueAtTime(f * 0.22, t + 0.08);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.25 * v, t + 0.004);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.09 + size * 0.012);
    osc.connect(og).connect(dest);
    osc.start(t);
    osc.stop(t + 0.25 + size * 0.02);
  }

  /** A hollow steel drum hit. */
  clang(p: THREE.Vector3, k: number): void {
    const o = this.out();
    if (!o) return;
    const v = this.gainAt(p, 200) * Math.min(1, 0.4 + k);
    if (v <= 0.002) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    for (const [f, a, d] of [
      [190, 0.3, 0.5],
      [523, 0.14, 0.3],
      [811, 0.08, 0.18],
    ] as [number, number, number][]) {
      const osc = ac.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = f * (0.95 + Math.random() * 0.1);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(a * v, t + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t + d);
      osc.connect(g).connect(dest);
      osc.start(t);
      osc.stop(t + d + 0.05);
    }
  }

  /** Fuse beep (higher as it speeds up). */
  beep(p: THREE.Vector3, rate: number): void {
    const o = this.out();
    if (!o) return;
    const v = this.gainAt(p, 140, 0.5);
    if (v <= 0.002) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const osc = ac.createOscillator();
    osc.type = 'square';
    osc.frequency.value = 1300 + rate * 60;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12 * v, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.07);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.1);
  }

  /** Trampoline: a springy boing (deeper for big pads and heavy things). */
  boing(p: THREE.Vector3, size: number, heavy: number): void {
    const o = this.out();
    if (!o) return;
    const v = this.gainAt(p, 400 + size * 6, 2);
    if (v <= 0.002) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const base = Math.max(45, 220 / Math.sqrt(Math.max(1, size / 6)) / (1 + heavy * 0.6));
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(base * 0.6, t);
    osc.frequency.exponentialRampToValueAtTime(base * 2.2, t + 0.12);
    osc.frequency.exponentialRampToValueAtTime(base * 1.4, t + 0.5);
    const lfo = ac.createOscillator();
    lfo.frequency.value = 18;
    const lg = ac.createGain();
    lg.gain.value = base * 0.18;
    lfo.connect(lg).connect(osc.frequency);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.5 * v, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.7);
    osc.connect(g).connect(dest);
    osc.start(t);
    lfo.start(t);
    osc.stop(t + 0.75);
    lfo.stop(t + 0.75);
  }

  /** Boost pad: a rising jet whoosh. */
  whoosh(p: THREE.Vector3, k: number): void {
    const o = this.out();
    if (!o) return;
    const v = this.gainAt(p, 200, 2);
    if (v <= 0.002) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.4;
    bp.frequency.setValueAtTime(300, t);
    bp.frequency.exponentialRampToValueAtTime(2600 + k * 1800, t + 0.45);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.55 * v, t + 0.06);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.7);
    src.connect(bp).connect(g).connect(dest);
    src.start(t);
    src.stop(t + 0.75);
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(120, t);
    osc.frequency.exponentialRampToValueAtTime(480 + k * 300, t + 0.4);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.08 * v, t + 0.05);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
    osc.connect(og).connect(dest);
    osc.start(t);
    osc.stop(t + 0.55);
  }

  /** Cannon: a deep thump with a cracking top. */
  thump(p: THREE.Vector3): void {
    const o = this.out();
    if (!o) return;
    const v = this.gainAt(p, 600, 3);
    if (v <= 0.002) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(110, t);
    osc.frequency.exponentialRampToValueAtTime(38, t + 0.35);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.9 * v, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.55);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.6);
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(5000, t);
    lp.frequency.exponentialRampToValueAtTime(300, t + 0.3);
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.5 * v, t + 0.005);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    src.connect(lp).connect(ng).connect(dest);
    src.start(t);
    src.stop(t + 0.4);
  }

  /** A cow on a ballistic trajectory has opinions. */
  moo(p: THREE.Vector3): void {
    const o = this.out();
    if (!o) return;
    const v = this.gainAt(p, 260, 2);
    if (v <= 0.002) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const f0 = 120 + Math.random() * 40;
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(f0 * 1.15, t);
    osc.frequency.linearRampToValueAtTime(f0, t + 0.25);
    osc.frequency.linearRampToValueAtTime(f0 * 0.82, t + 0.9);
    const f1 = ac.createBiquadFilter();
    f1.type = 'bandpass';
    f1.Q.value = 5;
    f1.frequency.setValueAtTime(420, t);
    f1.frequency.linearRampToValueAtTime(700, t + 0.3);
    f1.frequency.linearRampToValueAtTime(380, t + 0.9);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.4 * v, t + 0.08);
    g.gain.setValueAtTime(0.4 * v, t + 0.6);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.0);
    osc.connect(f1).connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 1.05);
  }
}
