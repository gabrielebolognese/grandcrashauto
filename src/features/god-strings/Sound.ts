import type { GameContext } from '../../game/contracts';
import type { StringKind } from './config';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N09 · string sounds, synthesized through the game's AudioContext + sfx bus: hook click, tie zip + clank, the
 * whip crack of a snap, the clothesline twang, and two loops that only run while needed: the creak (pitch and level
 * follow the highest tension in view) and the wedding-can rattle (level = the chain's speed).
 */
export class StringSound {
  private noise: AudioBuffer | null = null;
  private creak: { osc: OscillatorNode; lfo: OscillatorNode; g: GainNode; f: BiquadFilterNode } | null = null;
  private cans: { src: AudioBufferSourceNode; trem: OscillatorNode; g: GainNode } | null = null;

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
    let s = 4721;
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
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(dest);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }

  private burst(o: Out, t0: number, dur: number, vol: number, type: BiquadFilterType, f0: number, f1: number, att = 0.003): void {
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(f0, t0);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f).connect(g).connect(dest);
    src.start(t0, Math.random() * 1.5);
    src.stop(t0 + dur + 0.05);
  }

  hook(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'triangle', 1800, 2600, t, 0.004, 0.08, 0.08);
    this.tone(o, 'sine', 900, 900, t + 0.05, 0.004, 0.12, 0.05);
  }

  tie(kind: StringKind): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, t, 0.22, 0.12, 'bandpass', 900, 3800, 0.02); // the zip of the line running out
    if (kind === 'steel') {
      this.tone(o, 'square', 420, 410, t + 0.2, 0.002, 0.5, 0.05);
      this.tone(o, 'sine', 1260, 1250, t + 0.2, 0.002, 0.7, 0.04);
    } else if (kind === 'bungee') {
      this.tone(o, 'sine', 140, 320, t + 0.18, 0.01, 0.28, 0.12);
    } else this.tone(o, 'triangle', 240, 180, t + 0.2, 0.004, 0.18, 0.08);
  }

  /** A snap: whip crack (louder with the force), a twang for steel. power 0..1. */
  crack(kind: StringKind, power: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const p = Math.max(0.15, Math.min(1, power));
    this.burst(o, t, 0.09, 0.5 * p, 'highpass', 2500, 6000, 0.001);
    this.burst(o, t + 0.01, 0.35, 0.25 * p, 'lowpass', 900, 120, 0.002);
    if (kind === 'steel') this.tone(o, 'sawtooth', 620, 90, t, 0.002, 0.9, 0.08 * p);
    else if (kind === 'bungee') this.tone(o, 'sine', 380, 70, t, 0.004, 0.5, 0.12 * p);
  }

  /** Something hit a clothesline: a deep cable twang + the scrape. */
  twang(power: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const p = Math.max(0.2, Math.min(1, power));
    this.tone(o, 'sawtooth', 110, 55, t, 0.004, 1.4, 0.14 * p);
    this.tone(o, 'sine', 330, 160, t, 0.004, 1.1, 0.08 * p);
    this.burst(o, t, 0.6, 0.18 * p, 'bandpass', 4000, 1500, 0.005);
  }

  /** The loops, every frame: creak = highest tension share in view (0..1), cans = chain speed share (0..1). */
  loops(creak: number, cans: number): void {
    const want = creak > 0.25 || cans > 0.05;
    if (!want && !this.creak && !this.cans) return;
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    if (creak > 0.25 && !this.creak) {
      const osc = o.ac.createOscillator();
      osc.type = 'sawtooth';
      const f = o.ac.createBiquadFilter();
      f.type = 'bandpass';
      f.Q.value = 6;
      const g = o.ac.createGain();
      g.gain.value = 0;
      const lfo = o.ac.createOscillator();
      lfo.type = 'square';
      lfo.frequency.value = 9;
      const lg = o.ac.createGain();
      lg.gain.value = 0.5;
      const am = o.ac.createGain();
      am.gain.value = 0.5;
      lfo.connect(lg).connect(am.gain);
      osc.connect(f).connect(g).connect(am).connect(o.dest);
      osc.start();
      lfo.start();
      this.creak = { osc, lfo, g, f };
    }
    if (this.creak) {
      const c = this.creak;
      const k = Math.max(0, Math.min(1, (creak - 0.25) / 0.75));
      c.osc.frequency.setTargetAtTime(55 + 140 * k, t, 0.1);
      c.f.frequency.setTargetAtTime(300 + 900 * k, t, 0.1);
      c.lfo.frequency.setTargetAtTime(6 + 14 * k, t, 0.2);
      c.g.gain.setTargetAtTime(0.05 * k, t, 0.15);
    }
    if (cans > 0.05 && !this.cans) {
      const src = o.ac.createBufferSource();
      src.buffer = this.noiseBuf(o.ac);
      src.loop = true;
      const f = o.ac.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 3200;
      f.Q.value = 3;
      const g = o.ac.createGain();
      g.gain.value = 0;
      const trem = o.ac.createOscillator();
      trem.type = 'square';
      trem.frequency.value = 13;
      const tg = o.ac.createGain();
      tg.gain.value = 0.5;
      const am = o.ac.createGain();
      am.gain.value = 0.5;
      trem.connect(tg).connect(am.gain);
      src.connect(f).connect(g).connect(am).connect(o.dest);
      src.start();
      trem.start();
      this.cans = { src, trem, g };
    }
    if (this.cans) {
      const k = Math.max(0, Math.min(1, cans));
      this.cans.g.gain.setTargetAtTime(0.09 * k, t, 0.12);
      this.cans.trem.frequency.setTargetAtTime(9 + 16 * k, t, 0.2);
    }
  }

  dispose(): void {
    try {
      this.creak?.osc.stop();
      this.creak?.lfo.stop();
      this.cans?.src.stop();
      this.cans?.trem.stop();
    } catch {
      /* already stopped */
    }
    this.creak = null;
    this.cans = null;
  }
}
