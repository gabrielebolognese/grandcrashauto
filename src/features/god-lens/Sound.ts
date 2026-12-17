import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

type Out = { ac: AudioContext; dest: AudioNode };

/**
 * T2-N21 · lens sounds through the game's AudioContext + sfx bus: a cathedral hum while the lens hangs in the sky (an
 * organ-like fifth with slow beating), the sizzle + roar of the focus (noise, rising with heat, brighter for narrow
 * foci), glass tinkles, and the shatter (a crystalline crash with a choir-like shimmer chord). Loops are built once
 * and only their gains move.
 */
export class LensSound {
  private noise: AudioBuffer | null = null;
  private humG: GainNode | null = null;
  private humNodes: AudioScheduledSourceNode[] = [];
  private sizG: GainNode | null = null;
  private sizF: BiquadFilterNode | null = null;
  private roarG: GainNode | null = null;
  private tinkT = 0;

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
    let s = 7741;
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
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g).connect(dest);
    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
  }

  private burst(o: Out, f: number, q: number, t0: number, att: number, dur: number, vol: number, type: BiquadFilterType = 'lowpass'): void {
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const flt = ac.createBiquadFilter();
    flt.type = type;
    flt.frequency.value = f;
    flt.Q.value = q;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + att);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(flt).connect(g).connect(dest);
    src.start(t0, Math.random() * 1.2);
    src.stop(t0 + dur + 0.05);
  }

  private ensureLoops(o: Out): void {
    if (this.humG) return;
    const { ac, dest } = o;
    const hum = ac.createGain();
    hum.gain.value = 0;
    hum.connect(dest);
    for (const [f, v] of [[55, 0.5], [82.6, 0.32], [110.3, 0.22], [164.4, 0.1]] as const) {
      const osc = ac.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = f;
      const g = ac.createGain();
      g.gain.value = v;
      osc.connect(g).connect(hum);
      osc.start();
      this.humNodes.push(osc);
    }
    this.humG = hum;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 3000;
    f.Q.value = 0.7;
    const g = ac.createGain();
    g.gain.value = 0;
    src.connect(f).connect(g).connect(dest);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 180;
    const rg = ac.createGain();
    rg.gain.value = 0;
    src.connect(lp).connect(rg).connect(dest);
    src.start();
    this.humNodes.push(src);
    this.sizG = g;
    this.sizF = f;
    this.roarG = rg;
  }

  /** Every frame: hum level (lens presence × nearness), sizzle level 0..1, narrow 0..1 (pitch), roar near the focus. */
  loops(hum: number, sizzle: number, narrow: number, near: number): void {
    const o = this.out();
    if (!o) return;
    if (!this.humG && hum <= 0 && sizzle <= 0) return;
    this.ensureLoops(o);
    const t = o.ac.currentTime;
    this.humG!.gain.setTargetAtTime(hum * 0.09, t, 0.4);
    this.sizG!.gain.setTargetAtTime(sizzle * near * 0.16, t, 0.08);
    this.sizF!.frequency.setTargetAtTime(1800 + narrow * 4200, t, 0.2);
    this.roarG!.gain.setTargetAtTime(sizzle * near * 0.3, t, 0.15);
  }

  /** The lens arrives: a swelling chord. */
  arrive(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    for (const [f, d] of [[220, 0], [277.2, 0.15], [329.6, 0.3], [440, 0.45], [659.3, 0.7]] as const) this.tone(o, 'triangle', f, f * 1.003, t + d, 0.9, 3.4, 0.05);
    this.burst(o, 6000, 0.8, t, 1.2, 2.6, 0.04, 'highpass');
  }

  ignite(near: number): void {
    const o = this.out();
    if (!o || near <= 0.05) return;
    const t = o.ac.currentTime;
    this.burst(o, 700, 0.8, t, 0.04, 0.6, 0.12 * near);
  }

  tinkle(near: number): void {
    const o = this.out();
    if (!o || near <= 0.03) return;
    const t = o.ac.currentTime;
    if (t - this.tinkT < 0.06) return;
    this.tinkT = t;
    for (let i = 0; i < 4; i++) {
      const f = 2400 + Math.random() * 3600;
      this.tone(o, 'sine', f, f * 0.97, t + i * 0.035, 0.004, 0.35, 0.05 * near);
    }
    this.burst(o, 7000, 1.2, t, 0.005, 0.25, 0.06 * near, 'highpass');
  }

  /** The lens shatters: crash + a shimmering choir chord. */
  shatter(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.burst(o, 5000, 0.5, t, 0.01, 2.4, 0.4, 'highpass');
    this.burst(o, 900, 0.6, t, 0.02, 1.6, 0.3);
    this.tone(o, 'sine', 70, 30, t, 0.02, 1.8, 0.4);
    for (let i = 0; i < 18; i++) {
      const f = 1800 + Math.random() * 5200;
      this.tone(o, 'sine', f, f * 0.95, t + Math.random() * 1.4, 0.005, 0.6, 0.05);
    }
    for (const [f, d] of [[523.3, 0.2], [659.3, 0.35], [784, 0.5], [987.8, 0.7], [1318.5, 0.9]] as const) this.tone(o, 'sine', f, f * 1.01, t + d, 1.2, 4.5, 0.045);
  }

  /** A soft rise when the lens leaves. */
  leave(): void {
    const o = this.out();
    if (!o) return;
    const t = o.ac.currentTime;
    this.tone(o, 'triangle', 440, 880, t, 0.3, 1.6, 0.04);
  }

  dispose(): void {
    for (const n of this.humNodes) {
      try {
        n.stop();
        n.disconnect();
      } catch {
        /* gone */
      }
    }
    this.humNodes.length = 0;
    try {
      this.humG?.disconnect();
      this.sizG?.disconnect();
      this.roarG?.disconnect();
    } catch {
      /* gone */
    }
    this.humG = this.sizG = this.roarG = null;
    this.sizF = null;
  }
}
