import type { GameContext } from '../../game/contracts';

/**
 * B22 · voxel one-shots on the game's AudioContext (`ctx.audio.ac`, like B17 / B18): every cube that lands plucks a
 * note of a pentatonic scale (big cubes low and woody, small ones high and glassy) over a short block "clack"; a cube
 * rain launches with a rising sparkle arpeggio; a breaking tower groans in square-wave steps. Original synthesized
 * sounds, a few nodes each that stop themselves. Distance attenuation by hand; ≤ 14 plucks a second.
 */
const PENTA = [0, 2, 4, 7, 9, 12, 14, 16, 19, 21];

export class VoxelSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private budget = 0;
  private lastT = 0;
  private step = 0;

  constructor(private ctx: GameContext) {}

  private ready(): AudioContext | null {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a) return null;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 0.5);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.08));
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    return a.state === 'running' ? a : null;
  }

  private take(): boolean {
    const now = performance.now();
    this.budget = Math.min(14, this.budget + ((now - this.lastT) / 1000) * 14);
    this.lastT = now;
    if (this.budget < 1) return false;
    this.budget -= 1;
    return true;
  }

  /** A cube landing `dist` m away (size 1 / 2 / 4 m, impact speed m/s). */
  land(dist: number, size: number, speed: number): void {
    const k = (1 / (1 + dist / 60)) * Math.min(1, 0.25 + speed / 20);
    if (k < 0.03 || !this.take()) return;
    const ac = this.ready();
    if (!ac || !this.out || !this.noise) return;
    const t = ac.currentTime + Math.random() * 0.02;
    // the clack
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = size >= 4 ? 420 : size >= 2 ? 900 : 1800;
    bp.Q.value = 2.2;
    const g = ac.createGain();
    g.gain.value = 0.5 * k;
    src.connect(bp).connect(g).connect(this.out);
    src.start(t);
    src.stop(t + 0.25);
    // the pluck: a pentatonic note, walking up and down the scale
    this.step = (this.step + 1 + ((Math.random() * 3) | 0)) % PENTA.length;
    const base = size >= 4 ? 196 : size >= 2 ? 392 : 784;
    const f = base * Math.pow(2, PENTA[this.step] / 12);
    const o = ac.createOscillator();
    o.type = size >= 4 ? 'triangle' : 'square';
    o.frequency.value = f;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(f * 6, t);
    lp.frequency.exponentialRampToValueAtTime(f * 1.2, t + 0.3);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.16 * k, t + 0.008);
    og.gain.exponentialRampToValueAtTime(0.0001, t + (size >= 4 ? 0.55 : 0.3));
    o.connect(lp).connect(og).connect(this.out);
    o.start(t);
    o.stop(t + 0.6);
  }

  /** A cube rain launching: a rising pentatonic sparkle (8 notes). */
  rain(dist: number): void {
    const ac = this.ready();
    if (!ac || !this.out) return;
    const k = 1 / (1 + dist / 400);
    const t0 = ac.currentTime + 0.05;
    for (let i = 0; i < 8; i++) {
      const t = t0 + i * 0.07;
      const f = 523.25 * Math.pow(2, PENTA[i] / 12);
      const o = ac.createOscillator();
      o.type = 'square';
      o.frequency.value = f;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.07 * k, t + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.connect(g).connect(this.out);
      o.start(t);
      o.stop(t + 0.25);
    }
  }

  /** A tower breaking / landing: falling square-wave steps over a low rumble. */
  groan(dist: number, big = 1): void {
    const ac = this.ready();
    if (!ac || !this.out || !this.noise) return;
    const k = Math.min(1, big) / (1 + dist / 500);
    if (k < 0.02) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'square';
    for (let i = 0; i < 10; i++) o.frequency.setValueAtTime(220 * Math.pow(2, -PENTA[i % 5] / 12 - i * 0.12), t + i * 0.12);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 700;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12 * k, t + 0.04);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
    o.connect(lp).connect(g).connect(this.out);
    o.start(t);
    o.stop(t + 1.5);
    const r = ac.createOscillator();
    r.type = 'sine';
    r.frequency.setValueAtTime(70, t);
    r.frequency.exponentialRampToValueAtTime(32, t + 1.6);
    const rg = ac.createGain();
    rg.gain.setValueAtTime(0.5 * k, t);
    rg.gain.exponentialRampToValueAtTime(0.001, t + 1.8);
    r.connect(rg).connect(this.out);
    r.start(t);
    r.stop(t + 1.9);
  }

  dispose(): void {
    try {
      this.out?.disconnect();
    } catch {
      /* gone */
    }
    this.out = null;
    this.ac = null;
  }
}
