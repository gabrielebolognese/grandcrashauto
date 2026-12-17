import type { GameContext } from '../../game/contracts';

/**
 * B15 one-shots on the game's AudioContext (private `ctx.audio.ac`, as the other biome sounds): the crack + whip of
 * a snapping anchor chain, the grinding rumble of two isles colliding, the soft whump of something sinking into the
 * cloud sea. One noise buffer; every sound stops itself. Distance attenuation by hand.
 */
export class IsleSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;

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

  private noiseSrc(ac: AudioContext): AudioBufferSourceNode {
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    return src;
  }

  /** An anchor chain snaps `dist` m away: a metallic crack, a ringing ping falling in pitch, links rattling. */
  snap(dist: number): void {
    const ac = this.ready();
    if (!ac || !this.out || !this.noise) return;
    const k = 1 / (1 + dist / 260);
    if (k < 0.02) return;
    const t = ac.currentTime + Math.min(1.5, dist / 343);
    const n = this.noiseSrc(ac);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 1400;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.9 * k, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.35);
    n.connect(hp).connect(g).connect(this.out);
    n.start(t, Math.random());
    n.stop(t + 0.4);
    const o = ac.createOscillator();
    o.type = 'triangle';
    o.frequency.setValueAtTime(900, t);
    o.frequency.exponentialRampToValueAtTime(180, t + 1.6);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.28 * k, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 1.8);
    o.connect(og).connect(this.out);
    o.start(t);
    o.stop(t + 1.9);
    // rattle: a band-passed noise tremolo
    const r = this.noiseSrc(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 2600;
    bp.Q.value = 4;
    const rg = ac.createGain();
    rg.gain.setValueAtTime(0, t + 0.1);
    for (let i = 0; i < 10; i++) {
      rg.gain.setValueAtTime(0.25 * k * (1 - i / 10), t + 0.12 + i * 0.09);
      rg.gain.setValueAtTime(0.02 * k, t + 0.16 + i * 0.09);
    }
    rg.gain.setValueAtTime(0, t + 1.1);
    r.connect(bp).connect(rg).connect(this.out);
    r.start(t + 0.1, Math.random());
    r.stop(t + 1.2);
  }

  /** Two isles grinding into each other: a long low rumble with cracks. */
  grind(dist: number): void {
    const ac = this.ready();
    if (!ac || !this.out || !this.noise) return;
    const k = 1 / (1 + dist / 900);
    if (k < 0.02) return;
    const t = ac.currentTime + Math.min(3, dist / 343);
    const n = this.noiseSrc(ac);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(180, t);
    lp.frequency.linearRampToValueAtTime(90, t + 5);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(1.1 * k, t + 0.25);
    g.gain.setTargetAtTime(0, t + 3.5, 1.2);
    n.connect(lp).connect(g).connect(this.out);
    n.start(t, Math.random());
    n.stop(t + 8);
    for (let i = 0; i < 6; i++) {
      const c = this.noiseSrc(ac);
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 500 + Math.random() * 900;
      const cg = ac.createGain();
      const tc = t + 0.2 + Math.random() * 3.5;
      cg.gain.setValueAtTime(0.5 * k, tc);
      cg.gain.exponentialRampToValueAtTime(0.001, tc + 0.25);
      c.connect(bp).connect(cg).connect(this.out);
      c.start(tc, Math.random());
      c.stop(tc + 0.3);
    }
  }

  /** A soft deep whump + hiss: something plunging into the cloud sea. */
  puff(dist: number, size: number): void {
    const ac = this.ready();
    if (!ac || !this.out || !this.noise) return;
    const k = (1 / (1 + dist / 400)) * Math.min(1, 0.3 + size / 80);
    if (k < 0.02) return;
    const t = ac.currentTime + Math.min(2, dist / 343);
    const n = this.noiseSrc(ac);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1200, t);
    lp.frequency.exponentialRampToValueAtTime(150, t + 1.5);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.7 * k, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 2);
    n.connect(lp).connect(g).connect(this.out);
    n.start(t, Math.random());
    n.stop(t + 2.1);
  }

  dispose(): void {
    try {
      this.out?.disconnect();
    } catch {
      /* closed */
    }
  }
}
