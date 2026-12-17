import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * T2-N12 · shrapnel cam sound (T2): a wind roar (looped noise → lowpass → gain, level and cutoff ∝ the piece's speed)
 * while riding, a whoosh on every hop and on a wall passing within 15 m, a low thud on the impact. Through the game's
 * own AudioContext + sfx bus (volume settings apply); silent while the audio isn't running. The world muffle under
 * slow motion is F11's (CineMix stretches the world lowpass with engine.timeScale).
 */
export class ShrapnelSound {
  private noise: AudioBuffer | null = null;
  private src: AudioBufferSourceNode | null = null;
  private lp: BiquadFilterNode | null = null;
  private gain: GainNode | null = null;

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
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
    let seed = 91373;
    let last = 0;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      // slightly pink (smoothed) noise: a rounder roar
      last = last * 0.6 + ((seed / 2147483647) * 2 - 1) * 0.4;
      d[i] = last * 2;
    }
    this.noise = b;
    return b;
  }

  /** The roar starts (fades in). */
  start(): void {
    this.stop(0.05);
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    src.loop = true;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 0.9;
    lp.frequency.value = 400;
    const g = ac.createGain();
    g.gain.value = 0.0001;
    src.connect(lp).connect(g).connect(dest);
    src.start();
    this.src = src;
    this.lp = lp;
    this.gain = g;
  }

  /** Per frame: speed in m/s (game), level 0..1. */
  update(speed: number, level: number): void {
    const g = this.gain;
    const lp = this.lp;
    if (!g || !lp) return;
    const ac = g.context;
    const k = Math.min(1, speed / 70);
    const t = ac.currentTime;
    g.gain.setTargetAtTime(Math.max(0.0001, level * (0.08 + 0.55 * k * k)), t, 0.08);
    lp.frequency.setTargetAtTime(250 + 2600 * k, t, 0.1);
  }

  /** The roar fades out over `fade` seconds. */
  stop(fade = 0.5): void {
    const src = this.src;
    const g = this.gain;
    this.src = null;
    this.lp = null;
    this.gain = null;
    if (!src || !g) return;
    const t = g.context.currentTime;
    try {
      g.gain.cancelScheduledValues(t);
      g.gain.setValueAtTime(Math.max(0.0001, g.gain.value), t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + Math.max(0.02, fade));
      src.stop(t + Math.max(0.02, fade) + 0.05);
    } catch {
      /* already stopped */
    }
  }

  /** A whoosh (hop whip: strong; a wall passing by: soft). */
  whoosh(strength: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const dur = 0.22 + 0.2 * strength;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.6;
    bp.frequency.setValueAtTime(500, t);
    bp.frequency.exponentialRampToValueAtTime(3200, t + dur * 0.45);
    bp.frequency.exponentialRampToValueAtTime(700, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25 + 0.35 * strength, t + dur * 0.4);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(bp).connect(g).connect(dest);
    src.start(t, Math.random() * 1.5);
    src.stop(t + dur + 0.05);
  }

  /** The impact: a short low thud (harder = deeper and louder). */
  thud(speed: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const k = Math.min(1, speed / 60);
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(140 - 60 * k, t);
    osc.frequency.exponentialRampToValueAtTime(32, t + 0.45);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.35 + 0.45 * k, t + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.55);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.6);
  }
}
