import type { GameContext } from '../../game/contracts';

/**
 * B13 · crystal one-shots on the game's AudioContext (the private `ctx.audio.ac`, as B17 / B18): glassy bell chimes
 * (inharmonic partials: the road arches, cracks), the resonance hum swell, the shatter crash with falling tinkles,
 * the lightning-rod charge whine. ONE noise buffer made once; every sound is a few nodes that stop themselves.
 * Distance attenuation by hand (1 / (1 + d / ref)).
 */
export class CrystalSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private tinkleT = 0;

  constructor(private ctx: GameContext) {}

  private ready(): AudioContext | null {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a) return null;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.5);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    return a.state === 'running' ? a : null;
  }

  private att(dist: number, ref: number): number {
    return 1 / (1 + Math.max(0, dist) / ref);
  }

  /** A glass bell: fundamental + inharmonic partials, long ring. `bright` 0..1 adds the high partials. */
  bell(freq: number, gain: number, decay = 3.5, bright = 0.5, when = 0): void {
    const ac = this.ready();
    if (!ac || !this.out || gain < 0.005) return;
    const t = ac.currentTime + when;
    const P: [number, number, number][] = [
      [1, 1, 1],
      [2.76, 0.45 * (0.4 + bright), 0.6],
      [5.4, 0.25 * bright, 0.35],
      [8.93, 0.12 * bright, 0.2],
    ];
    for (const [k, a, dk] of P) {
      if (a < 0.01) continue;
      const o = ac.createOscillator();
      o.type = 'sine';
      o.frequency.value = Math.min(16000, freq * k);
      const g = ac.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(gain * a * 0.3, t + 0.006);
      g.gain.exponentialRampToValueAtTime(0.0005, t + decay * dk);
      o.connect(g).connect(this.out);
      o.start(t);
      o.stop(t + decay * dk + 0.05);
    }
  }

  /** A crystal crack at `dist` m: a sharp click + a high ping. */
  crack(dist: number): void {
    const ac = this.ready();
    if (!ac || !this.out || !this.noise) return;
    const k = this.att(dist, 160);
    if (k < 0.02) return;
    const t = ac.currentTime;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2500;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.5 * k, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    src.connect(hp).connect(g).connect(this.out);
    src.start(t, Math.random());
    src.stop(t + 0.15);
    this.bell(1800 + Math.random() * 1400, 0.5 * k, 1.2, 0.8);
  }

  /** The resonance hum: a slow chord swell (110 / 165 / 220 Hz beating), `dist` m away. */
  hum(dist: number, strength = 1): void {
    const ac = this.ready();
    if (!ac || !this.out) return;
    const k = this.att(dist, 400) * strength;
    if (k < 0.02) return;
    const t = ac.currentTime;
    for (const [f, a] of [[110, 1], [165.4, 0.6], [220.8, 0.45], [331, 0.25]] as [number, number][]) {
      const o = ac.createOscillator();
      o.type = 'sine';
      o.frequency.setValueAtTime(f * 0.98, t);
      o.frequency.linearRampToValueAtTime(f, t + 1.2);
      const g = ac.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.22 * a * k, t + 0.5);
      g.gain.setTargetAtTime(0, t + 1.4, 0.9);
      o.connect(g).connect(this.out);
      o.start(t);
      o.stop(t + 5);
    }
  }

  /** A crystal giant bursting `dist` m away (size 0..1): glass crash, low thump, tinkles falling for ~2 s. */
  shatter(dist: number, size: number): void {
    const ac = this.ready();
    if (!ac || !this.out || !this.noise) return;
    const k = this.att(dist, 300) * (0.5 + 0.5 * size);
    if (k < 0.02) return;
    const t = ac.currentTime;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(5200, t);
    bp.frequency.exponentialRampToValueAtTime(1800, t + 1.4);
    bp.Q.value = 0.6;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.9 * k, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 1.8);
    src.connect(bp).connect(g).connect(this.out);
    src.start(t, Math.random() * 0.5);
    src.stop(t + 1.9);
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(70, t);
    o.frequency.exponentialRampToValueAtTime(30, t + 0.8);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.8 * k, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 1);
    o.connect(og).connect(this.out);
    o.start(t);
    o.stop(t + 1.05);
    const n = 8 + Math.round(10 * size);
    for (let i = 0; i < n; i++) this.bell(2200 + Math.random() * 3800, 0.25 * k, 0.5 + Math.random() * 0.6, 0.6, 0.15 + Math.random() * (1.5 + size));
  }

  /** Shards hitting the ground (rate-limited). */
  tinkle(dist: number): void {
    const now = performance.now();
    if (now < this.tinkleT) return;
    this.tinkleT = now + 60;
    const k = this.att(dist, 120);
    if (k < 0.04) return;
    this.bell(3000 + Math.random() * 4000, 0.18 * k, 0.35, 0.4);
  }

  /** A lightning rod charging for `secs` s: a rising glassy whine. */
  charge(dist: number, secs: number): void {
    const ac = this.ready();
    if (!ac || !this.out) return;
    const k = this.att(dist, 500);
    if (k < 0.02) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(220, t);
    o.frequency.exponentialRampToValueAtTime(1760, t + secs);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(600, t);
    bp.frequency.exponentialRampToValueAtTime(4200, t + secs);
    bp.Q.value = 4;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.02 * k, t);
    g.gain.exponentialRampToValueAtTime(0.35 * k, t + secs);
    g.gain.exponentialRampToValueAtTime(0.001, t + secs + 0.08);
    o.connect(bp).connect(g).connect(this.out);
    o.start(t);
    o.stop(t + secs + 0.1);
  }
  /** B13-b · a mine cart over a rail joint `dist` m away: two short wooden-metal knocks. */
  clack(dist: number): void {
    const ac = this.ready();
    if (!ac || !this.out || !this.noise) return;
    const k = this.att(dist, 40);
    if (k < 0.04) return;
    const t0 = ac.currentTime;
    for (let n = 0; n < 2; n++) {
      const t = t0 + n * 0.11;
      const src = ac.createBufferSource();
      src.buffer = this.noise;
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 520 + Math.random() * 300;
      bp.Q.value = 3;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.55 * k, t);
      g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
      src.connect(bp).connect(g).connect(this.out);
      src.start(t, Math.random());
      src.stop(t + 0.09);
    }
  }

  /** B13-b · the observatory's lens beam firing `dist` m away: a falling glassy shriek + a blast of noise. */
  zap(dist: number): void {
    const ac = this.ready();
    if (!ac || !this.out || !this.noise) return;
    const k = this.att(dist, 300);
    if (k < 0.02) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(2400, t);
    o.frequency.exponentialRampToValueAtTime(180, t + 0.9);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 3200;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.35 * k, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + 1);
    o.connect(lp).connect(g).connect(this.out);
    o.start(t);
    o.stop(t + 1.05);
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const g2 = ac.createGain();
    g2.gain.setValueAtTime(0.4 * k, t);
    g2.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
    src.connect(g2).connect(this.out);
    src.start(t, Math.random() * 0.5);
    src.stop(t + 0.65);
    this.bell(1046.5, 0.6 * k, 3, 1);
  }
}
