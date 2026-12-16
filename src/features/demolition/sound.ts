import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * D07 · WebAudio one-shots on the game's sfx bus (volume settings apply, silent until the audio runs): the clack of a
 * charge snapping onto a column, the countdown beeps, the demolition siren (a slow two-tone wail through a horn
 * filter, started / stopped with the countdown), the sharp crack of a charge group.
 */
export class DemoSound {
  private last = { place: -9, crack: -9 };
  private siren: { stop(): void } | null = null;

  constructor(private ctx: GameContext) {}

  private now(): number {
    return this.ctx.engine.time;
  }

  /** A charge snaps on: a magnetic clack + a short wire zip. */
  place(remove = false): void {
    const t0 = this.now();
    if (t0 - this.last.place < 0.05) return;
    this.last.place = t0;
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const osc = ac.createOscillator();
    osc.type = 'square';
    osc.frequency.setValueAtTime(remove ? 600 : 1200, t);
    osc.frequency.exponentialRampToValueAtTime(remove ? 220 : 320, t + 0.06);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.16, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.09);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.1);
    const n = ac.createBufferSource();
    n.buffer = noiseBuffer(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 3800;
    bp.Q.value = 1.5;
    const gn = ac.createGain();
    gn.gain.setValueAtTime(0.0001, t + 0.03);
    gn.gain.linearRampToValueAtTime(0.09, t + 0.05);
    gn.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    n.connect(bp).connect(gn).connect(dest);
    n.start(t, Math.random());
    n.stop(t + 0.18);
  }

  /** Countdown beep (hi = the last seconds). */
  beep(hi: boolean): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.value = hi ? 1760 : 1320;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.22, t + 0.01);
    g.gain.setValueAtTime(0.22, t + (hi ? 0.2 : 0.11));
    g.gain.exponentialRampToValueAtTime(0.001, t + (hi ? 0.32 : 0.18));
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.35);
  }

  /** The demolition siren: a two-tone horn wail until stopSiren (or `seconds`). */
  startSiren(seconds: number): void {
    this.stopSiren();
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime;
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = 440;
    // the wail: 440 ↔ 660 Hz, 0.9 s per cycle
    const lfo = ac.createOscillator();
    lfo.type = 'triangle';
    lfo.frequency.value = 1 / 0.9;
    const lg = ac.createGain();
    lg.gain.value = 110;
    lfo.connect(lg).connect(osc.frequency);
    osc.frequency.setValueAtTime(550, t);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1500;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.07, t + 0.4);
    const end = t + Math.max(0.5, seconds);
    g.gain.setValueAtTime(0.07, end - 0.3);
    g.gain.linearRampToValueAtTime(0.0001, end);
    osc.connect(lp).connect(g).connect(dest);
    osc.start(t);
    lfo.start(t);
    osc.stop(end + 0.05);
    lfo.stop(end + 0.05);
    this.siren = {
      stop: () => {
        try {
          const n = ac.currentTime;
          g.gain.cancelScheduledValues(n);
          g.gain.setValueAtTime(g.gain.value, n);
          g.gain.linearRampToValueAtTime(0.0001, n + 0.15);
          osc.stop(n + 0.2);
          lfo.stop(n + 0.2);
        } catch {
          /* already stopped */
        }
      },
    };
  }

  stopSiren(): void {
    this.siren?.stop();
    this.siren = null;
  }

  /** A charge group goes off: a sharp crack + a low thump (n = charges in the group, d = distance m). */
  crack(n: number, d: number): void {
    const t0 = this.now();
    if (t0 - this.last.crack < 0.03) return;
    this.last.crack = t0;
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const k = Math.min(1, 60 / (60 + d)) * Math.min(1.4, 0.6 + n * 0.08);
    if (k < 0.02) return;
    const t = ac.currentTime + Math.min(0.6, d / 343);
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 900 + Math.random() * 600;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.55 * k, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    src.connect(hp).connect(g).connect(dest);
    src.start(t, Math.random());
    src.stop(t + 0.14);
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(110, t);
    osc.frequency.exponentialRampToValueAtTime(38, t + 0.25);
    const g2 = ac.createGain();
    g2.gain.setValueAtTime(0.0001, t);
    g2.gain.linearRampToValueAtTime(0.5 * k, t + 0.01);
    g2.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
    osc.connect(g2).connect(dest);
    osc.start(t);
    osc.stop(t + 0.32);
  }

  dispose(): void {
    this.stopSiren();
  }
}
