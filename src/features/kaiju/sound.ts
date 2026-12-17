import type { GameContext } from '../../game/contracts';
import { KAIJU } from './config';

/**
 * Y05 · Brinehorn's voice, synthesised on the game's AudioContext (sfx bus, duck-typed like Y04's UfoSound): the roar
 * (detuned saw growl through a sweeping band-pass + a breath of filtered noise + sub), the breath (rising whine over the
 * charge, then a hissing teal hum), the death bellow. Footfalls are F11's (Audio.ts listens to `kaijuStep`).
 * Gains (distance) and delays (d / 343) come from the caller.
 */
interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

export class KaijuSound {
  private noise: AudioBuffer | null = null;

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    if (!KAIJU.sound) return null;
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseSrc(ac: AudioContext): AudioBufferSourceNode {
    if (!this.noise || this.noise.sampleRate !== ac.sampleRate) {
      const len = Math.floor(ac.sampleRate * 2);
      const b = ac.createBuffer(1, len, ac.sampleRate);
      const d = b.getChannelData(0);
      let s = 51501;
      for (let i = 0; i < len; i++) {
        s = (s * 16807) % 2147483647;
        d[i] = (s / 2147483647) * 2 - 1;
      }
      this.noise = b;
    }
    const n = ac.createBufferSource();
    n.buffer = this.noise;
    n.loop = true;
    return n;
  }

  /** The roar: `seconds` long, pitch 0.7..1.3 (a groan = low pitch, short). */
  roar(gain: number, delay: number, seconds = 3.2, pitch = 1): void {
    const o = this.out();
    if (!o || gain < 0.02) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.02 + delay;
    const T = seconds;
    const v = Math.min(1, gain);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.6;
    bp.frequency.setValueAtTime(260 * pitch, t);
    bp.frequency.exponentialRampToValueAtTime(900 * pitch, t + T * 0.3);
    bp.frequency.exponentialRampToValueAtTime(380 * pitch, t + T);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 2400;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.55 * v, t + 0.35);
    g.gain.setValueAtTime(0.55 * v, t + T * 0.7);
    g.gain.exponentialRampToValueAtTime(0.0001, t + T);
    bp.connect(lp).connect(g).connect(dest);
    // growl: detuned saws with a fast wobble (the throat flutter)
    const lfo = ac.createOscillator();
    lfo.frequency.value = 23;
    const lg = ac.createGain();
    lg.gain.value = 9 * pitch;
    lfo.connect(lg);
    for (const [f, det] of [[72, -12], [74, 9], [109, 0], [146, -5]] as [number, number][]) {
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f * pitch * 0.8, t);
      osc.frequency.exponentialRampToValueAtTime(f * pitch * 1.15, t + T * 0.3);
      osc.frequency.exponentialRampToValueAtTime(f * pitch * 0.7, t + T);
      osc.detune.value = det;
      lg.connect(osc.frequency);
      osc.connect(bp);
      osc.start(t);
      osc.stop(t + T + 0.05);
    }
    lfo.start(t);
    lfo.stop(t + T + 0.05);
    // breath noise
    const n = this.noiseSrc(ac);
    const nb = ac.createBiquadFilter();
    nb.type = 'bandpass';
    nb.frequency.value = 700 * pitch;
    nb.Q.value = 0.7;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.3 * v, t + 0.4);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + T);
    n.connect(nb).connect(ng).connect(dest);
    n.start(t);
    n.stop(t + T + 0.05);
    // sub: the chest of it
    const sub = ac.createOscillator();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(38 * pitch, t);
    sub.frequency.linearRampToValueAtTime(30 * pitch, t + T);
    const sg = ac.createGain();
    sg.gain.setValueAtTime(0.0001, t);
    sg.gain.exponentialRampToValueAtTime(0.6 * v, t + 0.3);
    sg.gain.exponentialRampToValueAtTime(0.0001, t + T);
    sub.connect(sg).connect(dest);
    sub.start(t);
    sub.stop(t + T + 0.05);
  }

  /** Tide Breath: charge whine (`charge` s) then the beam's hiss + hum (`burn` s). */
  breath(gain: number, delay: number, charge: number, burn: number): void {
    const o = this.out();
    if (!o || gain < 0.02) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.02 + delay;
    const v = Math.min(1, gain);
    // whine
    const w = ac.createOscillator();
    w.type = 'triangle';
    w.frequency.setValueAtTime(160, t);
    w.frequency.exponentialRampToValueAtTime(1300, t + charge);
    const wg = ac.createGain();
    wg.gain.setValueAtTime(0.0001, t);
    wg.gain.exponentialRampToValueAtTime(0.22 * v, t + charge * 0.95);
    wg.gain.exponentialRampToValueAtTime(0.0001, t + charge + 0.25);
    w.connect(wg).connect(dest);
    w.start(t);
    w.stop(t + charge + 0.3);
    // beam: hum cluster + roaring hiss
    const tb = t + charge;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1800;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, tb);
    g.gain.exponentialRampToValueAtTime(0.42 * v, tb + 0.08);
    g.gain.setValueAtTime(0.42 * v, tb + burn - 0.4);
    g.gain.exponentialRampToValueAtTime(0.0001, tb + burn + 0.3);
    lp.connect(g).connect(dest);
    for (const [f, ty] of [[98, 'sawtooth'], [147, 'sawtooth'], [196, 'square'], [49, 'sine']] as [number, OscillatorType][]) {
      const osc = ac.createOscillator();
      osc.type = ty;
      osc.frequency.value = f;
      osc.detune.setValueAtTime(-30, tb);
      osc.detune.linearRampToValueAtTime(40, tb + burn);
      const og = ac.createGain();
      og.gain.value = ty === 'sine' ? 0.9 : 0.25;
      osc.connect(og).connect(lp);
      osc.start(tb);
      osc.stop(tb + burn + 0.35);
    }
    const n = this.noiseSrc(ac);
    const nb = ac.createBiquadFilter();
    nb.type = 'highpass';
    nb.frequency.value = 1400;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, tb);
    ng.gain.exponentialRampToValueAtTime(0.25 * v, tb + 0.1);
    ng.gain.exponentialRampToValueAtTime(0.0001, tb + burn + 0.3);
    n.connect(nb).connect(ng).connect(dest);
    n.start(tb);
    n.stop(tb + burn + 0.35);
  }
}
