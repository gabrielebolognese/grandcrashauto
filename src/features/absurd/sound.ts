import type { GameContext } from '../../game/contracts';
import { audioOut, glide, noiseBuffer } from '../fleet/special/audio';

/**
 * V07 · WebAudio voices (game AudioContext, sfx bus; silent until audio runs): a looping roar (rocket / turbojet:
 * noise through a band-pass + a sub rumble + an optional whine), the sonic boom (an N-wave double crack + a low
 * thump), the chute pop / rip, the chain clank and the wrecking ball's thud. TODO(F11): F11 may voice the events.
 */

export class Roar {
  private n: {
    ac: AudioContext; src: AudioBufferSourceNode; bp: BiquadFilterNode; lp: BiquadFilterNode; sub: OscillatorNode;
    whine: OscillatorNode; wg: GainNode; g: GainNode;
  } | null = null;

  constructor(private ctx: GameContext, private kind: 'rocket' | 'jet') {}

  /** power 0..1 (0 = silent), pitch 0..1 (speed / spool). */
  set(power: number, pitch: number): void {
    const o = audioOut(this.ctx);
    if (!o) {
      this.stop();
      return;
    }
    if (power <= 0.001 && !this.n) return;
    if (!this.n || this.n.ac !== o.ac) this.make(o.ac, o.dest);
    const n = this.n!;
    const rocket = this.kind === 'rocket';
    glide(n.bp.frequency, rocket ? 380 + pitch * 500 : 700 + pitch * 1600, n.ac, 0.08);
    glide(n.lp.frequency, rocket ? 1800 + power * 3200 : 2400 + pitch * 5000, n.ac, 0.08);
    glide(n.sub.frequency, rocket ? 38 + pitch * 20 : 55 + pitch * 50, n.ac, 0.1);
    glide(n.whine.frequency, rocket ? 0 : 900 + pitch * 3800, n.ac, 0.15);
    glide(n.wg.gain, rocket ? 0 : 0.05 + pitch * 0.05, n.ac, 0.1);
    glide(n.g.gain, power * (rocket ? 0.42 : 0.3), n.ac, 0.06);
  }

  private make(ac: AudioContext, dest: AudioNode): void {
    this.stop();
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    src.loop = true;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 0.6;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    const sub = ac.createOscillator();
    sub.type = 'sawtooth';
    const sg = ac.createGain();
    sg.gain.value = 0.35;
    const whine = ac.createOscillator();
    whine.type = 'triangle';
    const wg = ac.createGain();
    wg.gain.value = 0;
    const g = ac.createGain();
    g.gain.value = 0;
    src.connect(bp).connect(lp).connect(g);
    sub.connect(sg).connect(lp);
    whine.connect(wg).connect(g);
    g.connect(dest);
    src.start();
    sub.start();
    whine.start();
    this.n = { ac, src, bp, lp, sub, whine, wg, g };
  }

  stop(): void {
    const n = this.n;
    if (!n) return;
    try {
      n.src.stop();
      n.sub.stop();
      n.whine.stop();
    } catch {
      /* stopped */
    }
    n.g.disconnect();
    this.n = null;
  }
}

/** One-shot noise burst through a filter. */
function burst(ctx: GameContext, at: number, dur: number, gain: number, type: BiquadFilterType, freq: number, q = 0.7, attack = 0.004): void {
  const o = audioOut(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const src = ac.createBufferSource();
  src.buffer = noiseBuffer(ac);
  const f = ac.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  src.connect(f).connect(g).connect(dest);
  src.start(t, Math.random() * 1.5);
  src.stop(t + dur + 0.05);
}

function thump(ctx: GameContext, at: number, f0: number, f1: number, dur: number, gain: number): void {
  const o = audioOut(ctx);
  if (!o) return;
  const { ac, dest } = o;
  const t = ac.currentTime + at;
  const osc = ac.createOscillator();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(f0, t);
  osc.frequency.exponentialRampToValueAtTime(f1, t + dur);
  const g = ac.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0005, t + dur);
  osc.connect(g).connect(dest);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

/** The double crack of an N-wave + a chest thump + a long rolling tail. */
export function boomSound(ctx: GameContext): void {
  burst(ctx, 0, 0.5, 0.9, 'lowpass', 2600, 0.5, 0.002);
  burst(ctx, 0.13, 0.6, 0.8, 'lowpass', 2000, 0.5, 0.002);
  thump(ctx, 0, 90, 28, 1.1, 0.9);
  burst(ctx, 0.2, 2.6, 0.25, 'lowpass', 380, 0.4, 0.2);
}

export function chuteSound(ctx: GameContext, rip: boolean): void {
  if (rip) {
    burst(ctx, 0, 0.5, 0.5, 'highpass', 1800, 0.7, 0.002);
    burst(ctx, 0.05, 0.9, 0.3, 'bandpass', 900, 1.2, 0.01);
  } else {
    burst(ctx, 0, 0.18, 0.4, 'bandpass', 1200, 0.9, 0.002); // pop
    thump(ctx, 0.12, 120, 60, 0.35, 0.45); // canopy filling
    burst(ctx, 0.12, 0.6, 0.18, 'lowpass', 600, 0.5, 0.05);
  }
}

export function clankSound(ctx: GameContext, power: number): void {
  burst(ctx, 0, 0.22, 0.25 * power, 'bandpass', 2400, 6, 0.002);
  burst(ctx, 0.03, 0.3, 0.18 * power, 'bandpass', 3700, 9, 0.002);
}

export function thudSound(ctx: GameContext, power: number): void {
  thump(ctx, 0, 70, 30, 0.6, Math.min(1, 0.4 + power * 0.6));
  burst(ctx, 0, 0.4, 0.4 * power, 'lowpass', 900, 0.6, 0.003);
}

export function popSound(ctx: GameContext): void {
  thump(ctx, 0, 260, 90, 0.25, 0.5);
  burst(ctx, 0, 0.2, 0.3, 'bandpass', 1500, 1, 0.002);
}

/** Jet blast spool-up whoosh (once on reaching full power at a standstill). */
export function whooshSound(ctx: GameContext): void {
  burst(ctx, 0, 1.2, 0.35, 'bandpass', 700, 0.5, 0.3);
}

export { glide };
