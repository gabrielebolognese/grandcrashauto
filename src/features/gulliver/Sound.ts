import type { GameContext } from '../../game/contracts';
import { GV } from './config';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * Gulliver footsteps: a sub thump (sine 58 → 24 Hz, pitch falls with size) + a low-passed crunch of noise, delayed by
 * the distance (d / 343 s, on the audio clock) and attenuated with it. Token bucket: ≤ 6 thuds a second.
 */
export class StompSound {
  private noise: AudioBuffer | null = null;
  private tokens = 6;
  private lastT = 0;

  constructor(private readonly ctx: GameContext) {}

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 0.8);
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

  /** scale = absolute size of the stomper, dist = metres from the camera, near 0..1 (1 = here), land = a jump landing. */
  stomp(scale: number, dist: number, near: number, land: boolean): void {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return;
    const now = ac.currentTime;
    this.tokens = Math.min(6, this.tokens + (now - this.lastT) * 6);
    this.lastT = now;
    if (this.tokens < 1) return;
    this.tokens -= 1;
    const vol = Math.min(1.4, GV.volume * near * near * Math.min(1.6, 0.35 + scale / 10) * (land ? 1.6 : 1));
    if (vol < 0.02) return;
    const t0 = now + Math.min(0.6, dist / 343);
    const big = Math.min(1, Math.log2(Math.max(1, scale)) / 4.5);
    // sub thump
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(70 - 30 * big, t0);
    osc.frequency.exponentialRampToValueAtTime(22 + 8 * (1 - big), t0 + 0.35 + 0.3 * big);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.012);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.45 + 0.5 * big);
    osc.connect(g).connect(dest);
    osc.start(t0);
    osc.stop(t0 + 1.1);
    // crunch (gravel / asphalt under the sole)
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf(ac);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900 - 500 * big, t0);
    lp.frequency.exponentialRampToValueAtTime(120, t0 + 0.4);
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, t0);
    ng.gain.exponentialRampToValueAtTime(vol * 0.55, t0 + 0.01);
    ng.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.35 + 0.3 * big);
    src.connect(lp).connect(ng).connect(dest);
    src.start(t0);
    src.stop(t0 + 0.8);
  }
}
