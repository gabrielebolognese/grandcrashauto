import type { GameContext } from '../../game/contracts';
import { MC } from './config';

/**
 * B19 · the waste's sounds on the game's AudioContext (the private `ctx.audio.ac`, like B17 / B18): the wall horns
 * (three detuned saws through a slow low-pass swell, 4 s, scheduled `delay` s ahead: the siren chase + the speed of
 * sound), the breach klaxon, the reactor whine of a waking crawler, and the hum loop of the hovering monoliths (a
 * steady 48 Hz drone + its fifth, gain set per frame by distance). Distance attenuation by hand (1 / (1 + d / ref)),
 * far sounds darker (a low-pass falling with distance).
 */
export class MegaSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private humGain: GainNode | null = null;
  private humOn = false;

  constructor(private ctx: GameContext) {}

  private ready(): AudioContext | null {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a) return null;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 2);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.humGain = null;
      this.humOn = false;
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume * MC.soundVolume;
    return a.state === 'running' ? a : null;
  }

  /** A wall horn `dist` m away, starting `delay` s from now (pitch × 1 = 55 Hz fundamental). */
  horn(delay: number, dist: number, pitch = 1): void {
    const ac = this.ready();
    if (!ac || !this.out) return;
    const k = 1 / (1 + dist / 900);
    if (k < 0.015) return;
    const t = ac.currentTime + Math.max(0, delay);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    const bright = Math.max(260, 1800 / (1 + dist / 2500));
    lp.frequency.setValueAtTime(140, t);
    lp.frequency.linearRampToValueAtTime(bright, t + 0.9);
    lp.frequency.setTargetAtTime(bright * 0.6, t + 2.5, 0.8);
    lp.Q.value = 1.2;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.42 * k, t + 0.7);
    g.gain.setTargetAtTime(0.3 * k, t + 1.2, 0.8);
    g.gain.setTargetAtTime(0, t + 3.4, 0.5);
    lp.connect(g).connect(this.out);
    const f0 = 55 * pitch;
    for (const [m, det] of [[1, -6], [1, 7], [1.5, 0], [2, 3]] as [number, number][]) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(f0 * m * 0.94, t);
      o.frequency.linearRampToValueAtTime(f0 * m, t + 0.6);
      o.detune.value = det;
      o.connect(lp);
      o.start(t);
      o.stop(t + 5.5);
    }
  }

  /** The breach klaxon: a two-tone warble, 3 s. */
  klaxon(delay: number, dist: number): void {
    const ac = this.ready();
    if (!ac || !this.out) return;
    const k = 1 / (1 + dist / 600);
    if (k < 0.02) return;
    const t = ac.currentTime + Math.max(0, delay);
    const o = ac.createOscillator();
    o.type = 'square';
    for (let i = 0; i < 6; i++) o.frequency.setValueAtTime(i % 2 ? 392 : 523, t + i * 0.5);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1400 / (1 + dist / 3000);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.16 * k, t + 0.05);
    g.gain.setValueAtTime(0.16 * k, t + 2.9);
    g.gain.linearRampToValueAtTime(0, t + 3.1);
    o.connect(lp).connect(g).connect(this.out);
    o.start(t);
    o.stop(t + 3.2);
  }

  /** Grinding steel (a crawler's tracks): band-passed noise with a juddering gain, `seconds` long. */
  grind(dist: number, seconds: number): void {
    const ac = this.ready();
    if (!ac || !this.out || !this.noise) return;
    const k = 1 / (1 + dist / 400);
    if (k < 0.02) return;
    const t = ac.currentTime;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 420;
    bp.Q.value = 2.5;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    for (let i = 0; i < seconds * 3; i++) g.gain.setValueAtTime((0.25 + 0.2 * (i % 2)) * k, t + 0.2 + i / 3);
    g.gain.setTargetAtTime(0, t + seconds, 0.4);
    src.connect(bp).connect(g).connect(this.out);
    src.start(t);
    src.stop(t + seconds + 2);
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(32, t);
    o.frequency.linearRampToValueAtTime(48, t + seconds);
    const og = ac.createGain();
    og.gain.setValueAtTime(0, t);
    og.gain.linearRampToValueAtTime(0.3 * k, t + 1);
    og.gain.setTargetAtTime(0, t + seconds, 0.5);
    o.connect(og).connect(this.out);
    o.start(t);
    o.stop(t + seconds + 2);
  }

  /** A rising reactor whine (crawler wake: the overload before the blast). */
  whine(dist: number, seconds: number): void {
    const ac = this.ready();
    if (!ac || !this.out) return;
    const k = 1 / (1 + dist / 500);
    if (k < 0.02) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'triangle';
    o.frequency.setValueAtTime(90, t);
    o.frequency.exponentialRampToValueAtTime(1400, t + seconds);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.12 * k, t + seconds * 0.8);
    g.gain.linearRampToValueAtTime(0, t + seconds + 0.05);
    o.connect(g).connect(this.out);
    o.start(t);
    o.stop(t + seconds + 0.1);
  }

  /** The hovering monoliths' hum: call every frame with the distance to the nearest one (Infinity = off). */
  hum(dist: number): void {
    const want = dist < 1200;
    if (!want && !this.humOn) return;
    const ac = this.ready();
    if (!ac || !this.out) return;
    if (!this.humGain) {
      this.humGain = ac.createGain();
      this.humGain.gain.value = 0;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 320;
      for (const [f, a] of [[48, 0.5], [72, 0.3], [96.4, 0.12]] as [number, number][]) {
        const o = ac.createOscillator();
        o.type = 'sine';
        o.frequency.value = f;
        const og = ac.createGain();
        og.gain.value = a;
        o.connect(og).connect(lp);
        o.start();
      }
      lp.connect(this.humGain).connect(this.out);
    }
    this.humOn = want;
    const k = want ? 0.35 / (1 + dist / 220) : 0;
    this.humGain.gain.setTargetAtTime(k, ac.currentTime, 0.4);
  }

  dispose(): void {
    try {
      this.out?.disconnect();
    } catch {
      /* closed */
    }
    this.out = null;
    this.humGain = null;
    this.ac = null;
  }
}
