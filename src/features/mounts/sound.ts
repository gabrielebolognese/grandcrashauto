import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * V08 · WebAudio one-shots on the game's sfx bus (volume settings apply, silent until the audio runs): the impact
 * wrench that bolts hardware on, the dropper hatch, the turret servo, the plough's steel bang, a tyre pop.
 */
export class MountSound {
  private last = { ratchet: -9, servo: -9, click: -9 };

  constructor(private ctx: GameContext) {}

  private now(): number {
    return this.ctx.engine.time;
  }

  /** Impact wrench: a short rattling burst (bolting a piece on). */
  ratchet(): void {
    const t0 = this.now();
    if (t0 - this.last.ratchet < 0.12) return;
    this.last.ratchet = t0;
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const n = ac.createBufferSource();
    n.buffer = noiseBuffer(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 2600;
    bp.Q.value = 2.5;
    const g = ac.createGain();
    // 9 rattles over 0.22 s
    g.gain.setValueAtTime(0.0001, t);
    for (let i = 0; i < 9; i++) {
      const ti = t + i * 0.025;
      g.gain.setValueAtTime(0.22, ti);
      g.gain.exponentialRampToValueAtTime(0.01, ti + 0.018);
    }
    n.connect(bp).connect(g).connect(dest);
    n.start(t, Math.random());
    n.stop(t + 0.26);
  }

  /** A dry click (empty / nothing to detonate). */
  click(k = 0.5): void {
    const t0 = this.now();
    if (t0 - this.last.click < 0.08) return;
    this.last.click = t0;
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const osc = ac.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(1800, t);
    osc.frequency.exponentialRampToValueAtTime(700, t + 0.03);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.12 * k, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.04);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.05);
  }

  /** The hatch thunks open and a mine clatters out. */
  drop(_at: THREE.Vector3): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const osc = ac.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(220, t);
    osc.frequency.exponentialRampToValueAtTime(70, t + 0.1);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.28, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.15);
    // the mine's metal clack a beat later
    const n = ac.createBufferSource();
    n.buffer = noiseBuffer(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 3400;
    bp.Q.value = 4;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.setValueAtTime(0.25, t + 0.07);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    n.connect(bp).connect(ng).connect(dest);
    n.start(t, Math.random());
    n.stop(t + 0.14);
  }

  /** Turret servo: a short whirr while it slews (rate-limited ticks; k = how far it still has to turn). */
  servo(_dt: number, k: number): void {
    const t0 = this.now();
    if (t0 - this.last.servo < 0.11) return;
    this.last.servo = t0;
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(320 + 260 * k, t);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1400;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.045 * (0.4 + 0.6 * k), t + 0.02);
    g.gain.linearRampToValueAtTime(0.0001, t + 0.12);
    osc.connect(lp).connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.13);
  }

  /** The plough meets a car: a deep steel bang + scrape. k 0..1. */
  plough(k: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const vol = 0.3 + 0.5 * Math.max(0, Math.min(1, k));
    const osc = ac.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(110, t);
    osc.frequency.exponentialRampToValueAtTime(42, t + 0.35);
    const g = ac.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.47);
    const n = ac.createBufferSource();
    n.buffer = noiseBuffer(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(2400, t);
    bp.frequency.exponentialRampToValueAtTime(700, t + 0.5);
    bp.Q.value = 2;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(vol * 0.7, t);
    ng.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
    n.connect(bp).connect(ng).connect(dest);
    n.start(t, Math.random());
    n.stop(t + 0.58);
  }

  /** A tyre bursting on a spike: a bang + a hiss. */
  pop(_at: THREE.Vector3): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const n = ac.createBufferSource();
    n.buffer = noiseBuffer(ac);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1800;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.5, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    n.connect(lp).connect(g).connect(dest);
    n.start(t, Math.random());
    n.stop(t + 0.13);
    const h = ac.createBufferSource();
    h.buffer = noiseBuffer(ac);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 3000;
    const hg = ac.createGain();
    hg.gain.setValueAtTime(0.0001, t + 0.05);
    hg.gain.linearRampToValueAtTime(0.12, t + 0.1);
    hg.gain.exponentialRampToValueAtTime(0.001, t + 0.9);
    h.connect(hp).connect(hg).connect(dest);
    h.start(t + 0.05, Math.random());
    h.stop(t + 0.95);
  }
}
