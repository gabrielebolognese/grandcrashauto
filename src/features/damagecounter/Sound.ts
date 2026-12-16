import type { GameContext } from '../../game/contracts';
import { DC } from './config';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * Y13 built-in sounds (used when no F14 stinger answers): a brass fanfare hit for milestones (a bigger two-chord call
 * for $1B / $1T), the adjuster's stamp thump and a cash-register "ka-ching" on huge single items. Game AudioContext +
 * sfx bus (volume settings respected); silent while audio isn't running.
 */
export class CounterSound {
  private noise: AudioBuffer | null = null;
  private lastChing = -1e9;

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    if (!DC.sound) return null;
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 0.4);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 1313;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** Brass chord at t (sawtooth stack through a swelling low-pass). */
  private chord(ac: AudioContext, dest: AudioNode, t: number, root: number, dur: number, gain: number): void {
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.04);
    g.gain.setValueAtTime(gain, t + dur * 0.55);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 2;
    lp.frequency.setValueAtTime(500, t);
    lp.frequency.exponentialRampToValueAtTime(3200, t + 0.08);
    lp.frequency.exponentialRampToValueAtTime(1100, t + dur);
    lp.connect(g).connect(dest);
    const ratios = [1, 1.26, 1.5, 2];
    for (let i = 0; i < ratios.length; i++) {
      for (const det of [-6, 6]) {
        const o = ac.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = root * ratios[i];
        o.detune.value = det + (i === 3 ? 3 : 0);
        o.connect(lp);
        o.start(t);
        o.stop(t + dur + 0.05);
      }
    }
  }

  /** Milestone fanfare: level 0 = $1M … 4 = $1T. */
  fanfare(level: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.02;
    const base = 174.6 * Math.pow(1.122, Math.min(4, level)); // a whole step up per milestone
    const v = 0.06 + 0.012 * level;
    if (level >= 3) {
      this.chord(ac, dest, t, base * 0.75, 0.16, v);
      this.chord(ac, dest, t + 0.17, base * 0.75, 0.16, v);
      this.chord(ac, dest, t + 0.34, base, 1.1, v * 1.2);
    } else {
      this.chord(ac, dest, t, base * 0.75, 0.14, v);
      this.chord(ac, dest, t + 0.15, base, 0.85, v * 1.1);
    }
    this.cymbal(ac, dest, t + (level >= 3 ? 0.34 : 0.15), 0.05 + 0.01 * level);
  }

  private cymbal(ac: AudioContext, dest: AudioNode, t: number, gain: number): void {
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 5000;
    const g = ac.createGain();
    g.gain.setValueAtTime(gain, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.38);
    src.connect(hp).connect(g).connect(dest);
    src.start(t);
    src.stop(t + 0.4);
  }

  /** Rubber stamp: a dull thump + paper slap, `delay` s from now (the stamp lands mid-animation). */
  stamp(delay: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + delay;
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(140, t);
    osc.frequency.exponentialRampToValueAtTime(55, t + 0.12);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.22, t + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.2);
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1800;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.1, t);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.07);
    src.connect(bp).connect(ng).connect(dest);
    src.start(t);
    src.stop(t + 0.1);
  }

  /** Cash register on a single huge item (≤ 1 per 0.6 s). */
  ching(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    if (ac.currentTime - this.lastChing < 0.6) return;
    this.lastChing = ac.currentTime;
    const t = ac.currentTime + 0.01;
    for (const [f, dt] of [[2637, 0], [3520, 0.07]] as const) {
      const osc = ac.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = f;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t + dt);
      g.gain.exponentialRampToValueAtTime(0.05, t + dt + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dt + 0.5);
      osc.connect(g).connect(dest);
      osc.start(t + dt);
      osc.stop(t + dt + 0.55);
    }
  }
}
