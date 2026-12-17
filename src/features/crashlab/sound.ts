import type { GameContext } from '../../game/contracts';
import { audioOut, glide, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N02 · Crash Lab sounds (WebAudio, no assets, silent until audio runs): the rocket roar (looped noise through a
 * low-pass + a rumble oscillator, level = burn × closeness), the water-brake hiss, countdown beeps, the impact thump
 * (low sine drop + noise crack).
 */
export class LabSound {
  private v: { ac: AudioContext; out: GainNode; lp: BiquadFilterNode; rum: OscillatorNode; rg: GainNode; src: AudioBufferSourceNode; osc: OscillatorNode } | null = null;

  constructor(private ctx: GameContext) {}

  /** burn 0..1, k = distance level 0..1. */
  rocket(burn: number, k: number): void {
    if (burn <= 0.001 && !this.v) return;
    let v = this.v;
    if (!v) {
      v = this.v = this.build();
      if (!v) return;
    }
    const lvl = Math.min(1, burn) * k;
    glide(v.out.gain, lvl * 0.32, v.ac, 0.08);
    glide(v.lp.frequency, 400 + burn * 2600, v.ac, 0.1);
    glide(v.rg.gain, lvl * 0.5, v.ac, 0.1);
    if (lvl <= 0.001 && v.out.gain.value < 0.002) this.stop();
  }

  private build(): LabSound['v'] {
    const o = audioOut(this.ctx);
    if (!o) return null;
    const { ac, dest } = o;
    const out = ac.createGain();
    out.gain.value = 0;
    out.connect(dest);
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    src.loop = true;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 600;
    src.connect(lp);
    lp.connect(out);
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = 38;
    const rg = ac.createGain();
    rg.gain.value = 0;
    const rl = ac.createBiquadFilter();
    rl.type = 'lowpass';
    rl.frequency.value = 120;
    osc.connect(rl);
    rl.connect(rg);
    rg.connect(out);
    const rum = osc;
    src.start();
    osc.start();
    return { ac, out, lp, rum, rg, src, osc };
  }

  stop(): void {
    const v = this.v;
    if (!v) return;
    this.v = null;
    try {
      v.src.stop();
      v.osc.stop();
      v.out.disconnect();
    } catch {
      /* already stopped */
    }
  }

  /** Short beep (countdown): high = the last one. */
  beep(high: boolean): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + (high ? 0.5 : 0.18));
    const osc = ac.createOscillator();
    osc.type = 'square';
    osc.frequency.value = high ? 1320 : 880;
    osc.connect(g);
    g.connect(dest);
    osc.start(t);
    osc.stop(t + 0.6);
  }

  /** Water brakes: a falling hiss. */
  hiss(k: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(3200, t);
    bp.frequency.exponentialRampToValueAtTime(700, t + 1.4);
    bp.Q.value = 0.7;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.3 * Math.min(1, k), t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
    src.connect(bp);
    bp.connect(g);
    g.connect(dest);
    src.start(t);
    src.stop(t + 1.7);
  }

  /** The hit: a deep thump + crack, k 0..2. */
  thump(k: number): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(110, t);
    osc.frequency.exponentialRampToValueAtTime(28, t + 0.9);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.min(0.9, 0.35 + k * 0.25), t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
    osc.connect(g);
    g.connect(dest);
    osc.start(t);
    osc.stop(t + 1.5);
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 900;
    const g2 = ac.createGain();
    g2.gain.setValueAtTime(0.0001, t);
    g2.gain.exponentialRampToValueAtTime(Math.min(0.6, 0.2 + k * 0.2), t + 0.005);
    g2.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    src.connect(hp);
    hp.connect(g2);
    g2.connect(dest);
    src.start(t);
    src.stop(t + 0.4);
  }

  dispose(): void {
    this.stop();
  }
}
