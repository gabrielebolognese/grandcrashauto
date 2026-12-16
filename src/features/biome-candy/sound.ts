import type { GameContext } from '../../game/contracts';

/**
 * B18 · candy one-shots on the game's AudioContext (the private `ctx.audio.ac`, as B17's BoneSound): the geyser fizz
 * roar (a band-passed noise swell + a low whoomp), the squeak of a squashed gumdrop / marshmallow, the pop of a
 * lollipop disc, the glassy crack + rolling rumble of the Gumball Globe. ONE noise buffer, made once; every sound is a
 * few nodes that stop themselves. Distance attenuation by hand (1 / (1 + d / ref)).
 */
export class CandySound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private squeakT = 0;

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
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    return a.state === 'running' ? a : null;
  }

  private gainAt(dist: number, ref: number): number {
    return 1 / (1 + Math.max(0, dist) / ref);
  }

  /** A soda geyser erupting `dist` m away (strength 0..1). */
  fizz(dist: number, strength = 1): void {
    const ac = this.ready();
    if (!ac || !this.noise || !this.out) return;
    const k = this.gainAt(dist, 220) * strength;
    if (k < 0.01) return;
    const t = ac.currentTime;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(1800, t);
    bp.frequency.linearRampToValueAtTime(5200, t + 1.2);
    bp.frequency.linearRampToValueAtTime(3000, t + 7);
    bp.Q.value = 0.7;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.55 * k, t + 0.35);
    g.gain.setTargetAtTime(0.3 * k, t + 0.6, 1.5);
    g.gain.setTargetAtTime(0, t + 6.5, 0.6);
    src.connect(bp).connect(g).connect(this.out);
    src.start(t, Math.random() * 1.5);
    src.stop(t + 9);
    // the whoomp under it
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(90, t);
    o.frequency.exponentialRampToValueAtTime(38, t + 0.9);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.7 * k, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 1.1);
    o.connect(og).connect(this.out);
    o.start(t);
    o.stop(t + 1.2);
  }

  /** A rubbery squeak (squash, wobble), rate-limited. */
  squeak(dist: number): void {
    if (this.squeakT > performance.now()) return;
    this.squeakT = performance.now() + 90;
    const ac = this.ready();
    if (!ac || !this.out) return;
    const k = this.gainAt(dist, 60);
    if (k < 0.03) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'triangle';
    const f0 = 500 + Math.random() * 500;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(f0 * 2.2, t + 0.08);
    o.frequency.exponentialRampToValueAtTime(f0 * 0.8, t + 0.22);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.22 * k, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.25);
    o.connect(g).connect(this.out);
    o.start(t);
    o.stop(t + 0.3);
  }

  /** A candy pop (lollipop disc off its stick). */
  pop(dist: number): void {
    const ac = this.ready();
    if (!ac || !this.out) return;
    const k = this.gainAt(dist, 80);
    if (k < 0.03) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(900, t);
    o.frequency.exponentialRampToValueAtTime(240, t + 0.12);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.35 * k, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    o.connect(g).connect(this.out);
    o.start(t);
    o.stop(t + 0.2);
  }

  /** The Gumball Globe: a huge glassy crack, a tinkling shower and a long rolling rumble. */
  globe(dist: number): void {
    const ac = this.ready();
    if (!ac || !this.noise || !this.out) return;
    const k = this.gainAt(dist, 600);
    const t = ac.currentTime;
    // crack: bright noise burst
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2500;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.9 * k, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 1.6);
    src.connect(hp).connect(g).connect(this.out);
    src.start(t);
    src.stop(t + 1.8);
    // tinkles: a handful of high pings
    for (let i = 0; i < 14; i++) {
      const o = ac.createOscillator();
      o.type = 'sine';
      const ti = t + 0.1 + Math.random() * 2.5;
      o.frequency.value = 1800 + Math.random() * 3000;
      const og = ac.createGain();
      og.gain.setValueAtTime(0.0001, ti);
      og.gain.exponentialRampToValueAtTime(0.12 * k, ti + 0.005);
      og.gain.exponentialRampToValueAtTime(0.0001, ti + 0.4);
      o.connect(og).connect(this.out);
      o.start(ti);
      o.stop(ti + 0.45);
    }
    // rumble: low noise for the gumball flood
    const r = ac.createBufferSource();
    r.buffer = this.noise;
    r.loop = true;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 160;
    const rg = ac.createGain();
    rg.gain.setValueAtTime(0, t);
    rg.gain.linearRampToValueAtTime(1.1 * k, t + 1.5);
    rg.gain.setTargetAtTime(0, t + 10, 4);
    r.connect(lp).connect(rg).connect(this.out);
    r.start(t);
    r.stop(t + 26);
  }

  /** A cake mountain slumping: a deep wet rumble with a squelch on top. */
  slump(dist: number): void {
    const ac = this.ready();
    if (!ac || !this.noise || !this.out) return;
    const k = this.gainAt(dist, 900);
    if (k < 0.02) return;
    const t = ac.currentTime;
    const r = ac.createBufferSource();
    r.buffer = this.noise;
    r.loop = true;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(320, t);
    lp.frequency.exponentialRampToValueAtTime(90, t + 6);
    const rg = ac.createGain();
    rg.gain.setValueAtTime(0, t);
    rg.gain.linearRampToValueAtTime(1.2 * k, t + 0.4);
    rg.gain.setTargetAtTime(0, t + 4, 2.2);
    r.connect(lp).connect(rg).connect(this.out);
    r.start(t);
    r.stop(t + 14);
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(140, t);
    o.frequency.exponentialRampToValueAtTime(45, t + 1.4);
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 400;
    const og = ac.createGain();
    og.gain.setValueAtTime(0.4 * k, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 1.6);
    o.connect(f).connect(og).connect(this.out);
    o.start(t);
    o.stop(t + 1.7);
  }

  dispose(): void {
    this.out?.disconnect();
    this.out = null;
    this.ac = null;
  }
}
