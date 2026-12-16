import type { GameContext } from '../../game/contracts';
import { SKYRAIN } from './config';

/**
 * Y02 · Sky-rain sounds through the game's AudioContext (sfx bus, duck-typed like G04's SpawnSound), all synthesised:
 * a falling whistle (pitch sweeping down until the object lands), the piano KLANG (a dissonant cluster chord + a
 * snapped-string twang + a wooden crack), a cartoon moo, a car-landing crunch and the giant cow's rubbery BOING.
 * Distance attenuated against the listener (camera) by the caller: `gain` 0..1.
 */
interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

export class RainSound {
  private noise: AudioBuffer | null = null;
  chords = 0;

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    if (!SKYRAIN.sound) return null;
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 0.8);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 7177;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  private env(ac: AudioContext, t: number, peak: number, attack: number, decay: number): GainNode {
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
    return g;
  }

  private noiseHit(ac: AudioContext, dest: AudioNode, t: number, type: BiquadFilterType, freq: number, peak: number, decay: number): void {
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const f = ac.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    const g = this.env(ac, t, peak, 0.004, decay);
    src.connect(f).connect(g).connect(dest);
    src.start(t);
    src.stop(t + decay + 0.05);
  }

  /** The classic falling whistle, `seconds` long (≤ 4.5), pitch sliding down. */
  whistle(seconds: number, gain: number): void {
    const o = this.out();
    if (!o || gain < 0.03) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const d = Math.max(0.6, Math.min(4.5, seconds));
    const osc = ac.createOscillator();
    osc.type = 'sine';
    const f0 = 1700 + Math.random() * 500;
    osc.frequency.setValueAtTime(f0, t);
    osc.frequency.exponentialRampToValueAtTime(f0 * 0.38, t + d);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.09 * gain, t + d * 0.3);
    g.gain.linearRampToValueAtTime(0.16 * gain, t + d * 0.95);
    g.gain.exponentialRampToValueAtTime(0.0001, t + d + 0.05);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + d + 0.1);
  }

  /** KLANG: low thump + crack, a dissonant cluster that rings out, a snapped string twanging down. */
  klang(gain: number, giant = false): void {
    this.chords++;
    const o = this.out();
    if (!o || gain < 0.02) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const k = giant ? 0.5 : 1;
    this.noiseHit(ac, dest, t, 'lowpass', giant ? 300 : 700, 0.7 * gain, giant ? 0.9 : 0.35);
    this.noiseHit(ac, dest, t, 'bandpass', 2600, 0.35 * gain, 0.12);
    // cluster: semitone-crowded piano partials (bass + middle), each a short decaying triangle
    const notes = [55, 58.27, 61.74, 220, 233.08, 246.94, 329.63, 349.23, 466.16];
    for (const n of notes) {
      const osc = ac.createOscillator();
      osc.type = 'triangle';
      osc.frequency.value = n * k * (1 + (Math.random() - 0.5) * 0.01);
      const g = this.env(ac, t, (0.07 * gain) / Math.sqrt(n / 55), 0.005, giant ? 4 : 2.2);
      osc.connect(g).connect(dest);
      osc.start(t);
      osc.stop(t + (giant ? 4.2 : 2.4));
    }
    // twang: a snapped string sliding down with a fast vibrato
    const tw = ac.createOscillator();
    tw.type = 'sawtooth';
    tw.frequency.setValueAtTime(880 * k, t + 0.05);
    tw.frequency.exponentialRampToValueAtTime(140 * k, t + 1.3);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2200;
    const lfo = ac.createOscillator();
    lfo.frequency.value = 9;
    const lg = ac.createGain();
    lg.gain.value = 18;
    lfo.connect(lg).connect(tw.frequency);
    const g = this.env(ac, t + 0.05, 0.09 * gain, 0.01, 1.3);
    tw.connect(lp).connect(g).connect(dest);
    tw.start(t + 0.05);
    lfo.start(t + 0.05);
    tw.stop(t + 1.5);
    lfo.stop(t + 1.5);
  }

  /** A falling cow's long, worried moo (pitch rises as it comes closer: a poor man's Doppler). */
  moo(gain: number, approach = 1): void {
    const o = this.out();
    if (!o || gain < 0.05) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const f = (105 + Math.random() * 25) * approach;
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(f * 0.9, t);
    osc.frequency.linearRampToValueAtTime(f * 1.15, t + 0.35);
    osc.frequency.linearRampToValueAtTime(f * 0.8, t + 1.1);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(300, t);
    lp.frequency.linearRampToValueAtTime(900, t + 0.3);
    lp.frequency.linearRampToValueAtTime(350, t + 1.1);
    lp.Q.value = 6;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.2 * gain, t + 0.12);
    g.gain.setValueAtTime(0.2 * gain, t + 0.8);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.2);
    osc.connect(lp).connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 1.3);
  }

  /** A car slamming down: low crunch + glass tinkle. */
  crunch(gain: number): void {
    const o = this.out();
    if (!o || gain < 0.03) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    this.noiseHit(ac, dest, t, 'lowpass', 420, 0.8 * gain, 0.45);
    this.noiseHit(ac, dest, t + 0.02, 'bandpass', 1300, 0.3 * gain, 0.25);
    this.noiseHit(ac, dest, t + 0.05, 'highpass', 5500, 0.18 * gain, 0.3);
  }

  /** The inflatable cow's bounce. */
  boing(gain: number): void {
    const o = this.out();
    if (!o || gain < 0.03) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(70, t);
    osc.frequency.exponentialRampToValueAtTime(260, t + 0.18);
    osc.frequency.exponentialRampToValueAtTime(90, t + 0.7);
    const lfo = ac.createOscillator();
    lfo.frequency.value = 14;
    const lg = ac.createGain();
    lg.gain.value = 25;
    lfo.connect(lg).connect(osc.frequency);
    const g = this.env(ac, t, 0.45 * gain, 0.01, 0.8);
    osc.connect(g).connect(dest);
    osc.start(t);
    lfo.start(t);
    osc.stop(t + 0.9);
    lfo.stop(t + 0.9);
    this.noiseHit(ac, dest, t, 'lowpass', 200, 0.6 * gain, 0.4);
  }

  /** The rain begins: a distant rising rush. */
  incoming(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 1.4;
    f.frequency.setValueAtTime(300, t);
    f.frequency.exponentialRampToValueAtTime(1400, t + 3);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12, t + 2.5);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 3.6);
    src.connect(f).connect(g).connect(dest);
    src.start(t);
    src.stop(t + 3.7);
  }
}
