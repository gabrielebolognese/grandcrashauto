import type { GameContext } from '../../game/contracts';
import { SPAWN } from './config';

/**
 * G04 · Spawn sounds through the game's AudioContext (sfx bus; silent while audio is locked), real time:
 * `pop` = a soft down-swept bloop when things appear in front of you, `whistle` = the falling whistle of a sky drop
 * (lasts until the first item lands), `crack` = a wood splinter (rate-limited). Audio internals are read duck-typed
 * (same as G03's SwapFx).
 */
interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

export class SpawnSound {
  private noise: AudioBuffer | null = null;
  private crackT = 0;

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    if (!SPAWN.sound) return null;
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 0.5);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 4242;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** Things appear: a bloop per batch (bigger batches = lower and fuller). */
  pop(n: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const big = Math.min(1, Math.log2(1 + n) / 5);
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(620 - big * 220, t);
    osc.frequency.exponentialRampToValueAtTime(150 - big * 60, t + 0.18 + big * 0.1);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.28 + big * 0.12, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3 + big * 0.15);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.5);
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2400;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.12, t + 0.006);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
    src.connect(hp).connect(ng).connect(dest);
    src.start(t);
    src.stop(t + 0.12);
  }

  /** A sky drop: the falling whistle, `seconds` long (until the first item lands). */
  whistle(seconds: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const d = Math.max(0.8, Math.min(7, seconds));
    const t = ac.currentTime + 0.02;
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1750, t);
    osc.frequency.exponentialRampToValueAtTime(520, t + d);
    const vib = ac.createOscillator();
    vib.frequency.value = 7;
    const vg = ac.createGain();
    vg.gain.value = 14;
    vib.connect(vg).connect(osc.frequency);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.07, t + Math.min(0.6, d * 0.3));
    g.gain.setValueAtTime(0.09, t + d * 0.85);
    g.gain.exponentialRampToValueAtTime(0.0001, t + d);
    osc.connect(g).connect(dest);
    osc.start(t);
    vib.start(t);
    osc.stop(t + d + 0.05);
    vib.stop(t + d + 0.05);
  }

  /** A crate splinters (volume by distance from the camera, ≤ 10 per second). */
  crack(dist: number): void {
    const now = performance.now();
    if (now - this.crackT < 100 || dist > 140) return;
    const o = this.out();
    if (!o) return;
    this.crackT = now;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    const vol = 0.3 * Math.max(0.08, 1 - dist / 140);
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    src.playbackRate.value = 0.7 + Math.random() * 0.5;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 900 + Math.random() * 700;
    bp.Q.value = 0.9;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.004);
    g.gain.exponentialRampToValueAtTime(vol * 0.25, t + 0.05);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
    src.connect(bp).connect(g).connect(dest);
    src.start(t);
    src.stop(t + 0.25);
  }
}
