import type { GameContext } from '../../game/contracts';
import type { CrackPhase } from './Crack';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N14 · planet sounds, synthesized through the game's AudioContext + sfx bus: the space hum (a low detuned drone
 * while you are on a planet), the core rumble (filtered noise swelling for the crack's 2 s), the crack (a deep boom +
 * grinding), the reform pull (a rising groan) and its slam, the orbit / launch whoosh. Nothing when audio is locked.
 */
export class PlanetSound {
  private noise: AudioBuffer | null = null;
  private humNodes: { osc: OscillatorNode[]; g: GainNode } | null = null;
  private humOn = false;
  private last: CrackPhase = 'whole';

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
    let s = 4711;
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

  private burst(o: Out, t0: number, att: number, dur: number, vol: number, type: BiquadFilterType, f0: number, f1: number): void {
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    src.loop = dur > 1.8;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(f0, t0);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f).connect(g).connect(dest);
    src.start(t0, Math.random() * 0.3);
    src.stop(t0 + dur + 0.05);
  }

  /** The core rumble before the crack. */
  rumble(seconds: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, t, seconds * 0.85, seconds + 0.3, 0.55, 'lowpass', 90, 260);
    this.tone(o, 'sawtooth', 32, 44, t, seconds * 0.8, seconds + 0.2, 0.12);
  }

  /** The planet bursting open. */
  crack(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 70, 22, t, 0.01, 2.4, 0.7);
    this.burst(o, t, 0.005, 0.5, 0.6, 'bandpass', 1800, 300);
    this.burst(o, t + 0.05, 0.3, 4, 0.3, 'lowpass', 400, 60);
  }

  /** The plates pulled home (a rising groan). */
  pull(seconds: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sawtooth', 28, 70, t, seconds * 0.9, seconds, 0.1);
    this.burst(o, t, seconds * 0.9, seconds, 0.3, 'lowpass', 120, 500);
  }

  /** THUD. */
  slam(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'sine', 90, 30, t, 0.004, 1.2, 0.9);
    this.burst(o, t, 0.003, 0.35, 0.7, 'lowpass', 2400, 120);
  }

  whoosh(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, t, 0.25, 1.4, 0.35, 'bandpass', 300, 2400);
  }

  /** The space hum while on a planet. */
  hum(on: boolean): void {
    this.humOn = on;
  }

  update(_realDt: number, active: boolean, phase: CrackPhase): void {
    // phase edges → one-shots (the system changes phase inside fixed steps)
    if (phase !== this.last) {
      if (phase === 'cracked') this.crack();
      else if (phase === 'whole' && this.last === 'reform') this.slam();
      this.last = phase;
    }
    const want = this.humOn && active;
    if (want && !this.humNodes) {
      const o = this.out();
      if (!o) return;
      const { ac, dest } = o;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, ac.currentTime);
      g.gain.exponentialRampToValueAtTime(0.05, ac.currentTime + 2);
      g.connect(dest);
      const osc: OscillatorNode[] = [];
      for (const f of [55, 82.4, 110.6]) {
        const x = ac.createOscillator();
        x.type = 'sine';
        x.frequency.value = f;
        x.connect(g);
        x.start();
        osc.push(x);
      }
      this.humNodes = { osc, g };
    } else if (!want && this.humNodes) this.stopHum();
  }

  private stopHum(): void {
    const n = this.humNodes;
    if (!n) return;
    this.humNodes = null;
    try {
      const t = n.g.context.currentTime;
      n.g.gain.cancelScheduledValues(t);
      n.g.gain.setValueAtTime(Math.max(0.0001, n.g.gain.value), t);
      n.g.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
      for (const o of n.osc) o.stop(t + 0.7);
    } catch {
      /* audio gone */
    }
  }

  dispose(): void {
    this.stopHum();
  }
}
