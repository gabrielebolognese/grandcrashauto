import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N15 · Sky-road sounds, synthesized through the game's AudioContext + sfx bus: the segment clack (a wooden-steel
 * knock, pitch rising along the road), the break crack (noise burst + low boom), the deck groan of a hinge (a slow
 * detuned saw sweep) and the boost whoosh. Rate-limited so a 4 km road does not machine-gun the mixer.
 */
export class RoadSound {
  private noise: AudioBuffer | null = null;
  private lastClack = 0;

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
    const len = Math.floor(ac.sampleRate * 1.5);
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
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(dest);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }

  private burst(o: Out, t0: number, dur: number, vol: number, type: BiquadFilterType, f0: number, f1: number): void {
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.setValueAtTime(f0, t0);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(f).connect(g).connect(dest);
    src.start(t0, Math.random() * 0.5);
    src.stop(t0 + dur + 0.05);
  }

  /** One segment flipping into place; `k` = its index (pitch walks up), `dist` m from the listener. */
  clack(k: number, dist: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    if (t - this.lastClack < 0.06) return;
    this.lastClack = t;
    const v = Math.max(0.02, 0.22 / (1 + dist / 120));
    const f = 320 + ((k * 37) % 9) * 22;
    this.tone(o, 'triangle', f, f * 0.6, t, 0.002, 0.09, v);
    this.burst(o, t, 0.05, v * 0.8, 'bandpass', 2400, 900);
  }

  crack(dist: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const v = Math.max(0.05, 0.7 / (1 + dist / 250));
    this.burst(o, t, 0.35, v, 'highpass', 3000, 600);
    this.tone(o, 'sine', 90, 32, t, 0.01, 1.1, v * 0.9);
    this.burst(o, t + 0.05, 1.4, v * 0.5, 'lowpass', 900, 80);
  }

  groan(dist: number): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    const v = Math.max(0.03, 0.3 / (1 + dist / 250));
    this.tone(o, 'sawtooth', 70, 46, t, 0.25, 1.6, v * 0.5);
    this.tone(o, 'sawtooth', 73, 44, t + 0.05, 0.3, 1.5, v * 0.4);
  }

  whoosh(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, t, 0.7, 0.25, 'bandpass', 500, 2600);
  }

  /** The paving head starts / ends. */
  pave(on: boolean): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    if (on) this.tone(o, 'triangle', 330, 660, t, 0.01, 0.25, 0.12);
    else this.tone(o, 'triangle', 660, 220, t, 0.01, 0.35, 0.12);
  }
}
