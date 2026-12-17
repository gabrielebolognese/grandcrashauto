import type { GameContext } from '../../game/contracts';

interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

/**
 * T2-N06 · Trailer sound (synthesized through the game's AudioContext + sfx bus; silent until audio runs): countdown
 * ticks + the clapper, the trailer "braam" hit under title cards, a drum riser that builds toward the last beat and the
 * logo sting (sub boom + shimmer). F11's cine sound plays its own layers on top when present.
 */
export class StoryboardSound {
  private noise: AudioBuffer | null = null;
  private riserGain: GainNode | null = null;
  private riserNodes: AudioScheduledSourceNode[] = [];

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 1.5);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let seed = 9157;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      d[i] = (seed / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  /** Countdown pip (n = 3, 2, 1). */
  tick(n: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    try {
      const osc = ac.createOscillator();
      osc.type = 'square';
      osc.frequency.value = n <= 1 ? 1320 : 880;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.18, t + 0.005);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
      osc.connect(g).connect(dest);
      osc.start(t);
      osc.stop(t + 0.14);
    } catch {
      /* audio busy */
    }
  }

  /** The clapper: a sharp wooden snap. */
  clap(): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.005;
    try {
      const src = ac.createBufferSource();
      src.buffer = this.noiseBuf(ac);
      const hp = ac.createBiquadFilter();
      hp.type = 'bandpass';
      hp.frequency.value = 2400;
      hp.Q.value = 1.4;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.9, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.09);
      src.connect(hp).connect(g).connect(dest);
      src.start(t, 0.2, 0.12);
      const k = ac.createOscillator();
      k.type = 'triangle';
      k.frequency.setValueAtTime(420, t);
      k.frequency.exponentialRampToValueAtTime(120, t + 0.06);
      const kg = ac.createGain();
      kg.gain.setValueAtTime(0.5, t);
      kg.gain.exponentialRampToValueAtTime(0.0001, t + 0.08);
      k.connect(kg).connect(dest);
      k.start(t);
      k.stop(t + 0.1);
    } catch {
      /* audio busy */
    }
  }

  /** The trailer hit: a detuned low brass-ish "braam" + sub, `len` seconds. */
  hit(len = 1.6, gain = 0.5): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    try {
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(1800, t);
      lp.frequency.exponentialRampToValueAtTime(220, t + len);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(gain, t + 0.03);
      g.gain.exponentialRampToValueAtTime(0.0001, t + len);
      lp.connect(g).connect(dest);
      for (const f of [55, 55.7, 82.4, 110.3]) {
        const osc = ac.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = f;
        osc.connect(lp);
        osc.start(t);
        osc.stop(t + len + 0.05);
      }
      const sub = ac.createOscillator();
      sub.type = 'sine';
      sub.frequency.setValueAtTime(70, t);
      sub.frequency.exponentialRampToValueAtTime(32, t + len * 0.8);
      const sg = ac.createGain();
      sg.gain.setValueAtTime(0.7 * gain, t);
      sg.gain.exponentialRampToValueAtTime(0.0001, t + len);
      sub.connect(sg).connect(dest);
      sub.start(t);
      sub.stop(t + len + 0.05);
    } catch {
      /* audio busy */
    }
  }

  /** A drum riser for `seconds`: accelerating toms + rising noise; cut by stopRiser() or ends by itself. */
  riser(seconds: number): void {
    this.stopRiser();
    const o = this.out();
    if (!o || !(seconds > 0.5)) return;
    const { ac, dest } = o;
    const t0 = ac.currentTime + 0.02;
    const end = t0 + seconds;
    try {
      const bus = ac.createGain();
      bus.gain.value = 1;
      bus.connect(dest);
      this.riserGain = bus;
      // noise swell
      const src = ac.createBufferSource();
      src.buffer = this.noiseBuf(ac);
      src.loop = true;
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 1.5;
      bp.frequency.setValueAtTime(250, t0);
      bp.frequency.exponentialRampToValueAtTime(6000, end);
      const ng = ac.createGain();
      ng.gain.setValueAtTime(0.0001, t0);
      ng.gain.exponentialRampToValueAtTime(0.28, end);
      src.connect(bp).connect(ng).connect(bus);
      src.start(t0);
      src.stop(end + 0.05);
      this.riserNodes.push(src);
      // toms: interval 0.5 s → 0.07 s
      let tt = t0;
      let k = 0;
      while (tt < end && k < 90) {
        const p = (tt - t0) / seconds;
        const osc = ac.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(90 + 60 * p, tt);
        osc.frequency.exponentialRampToValueAtTime(45 + 30 * p, tt + 0.12);
        const g = ac.createGain();
        g.gain.setValueAtTime(0.0001, tt);
        g.gain.exponentialRampToValueAtTime(0.15 + 0.35 * p, tt + 0.004);
        g.gain.exponentialRampToValueAtTime(0.0001, tt + 0.16);
        osc.connect(g).connect(bus);
        osc.start(tt);
        osc.stop(tt + 0.18);
        this.riserNodes.push(osc);
        tt += 0.5 - 0.43 * p * p;
        k++;
      }
    } catch {
      /* audio busy */
    }
  }

  stopRiser(): void {
    const g = this.riserGain;
    this.riserGain = null;
    const a = this.out();
    if (g && a) {
      try {
        g.gain.setTargetAtTime(0, a.ac.currentTime, 0.04);
      } catch {
        /* closed */
      }
    }
    for (const n of this.riserNodes) {
      try {
        n.stop(a ? a.ac.currentTime + 0.2 : 0);
      } catch {
        /* already stopped */
      }
    }
    this.riserNodes.length = 0;
    if (g) setTimeout(() => g.disconnect(), 400);
  }

  /** Logo sting: a big hit + a shimmering high chord. */
  sting(): void {
    this.stopRiser();
    this.hit(2.6, 0.6);
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.05;
    try {
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.07, t + 0.4);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 3);
      g.connect(dest);
      for (const f of [659.3, 830.6, 987.8, 1318.5]) {
        const osc = ac.createOscillator();
        osc.type = 'triangle';
        osc.frequency.value = f;
        osc.detune.value = (f % 7) - 3;
        osc.connect(g);
        osc.start(t);
        osc.stop(t + 3.1);
      }
    } catch {
      /* audio busy */
    }
  }

  dispose(): void {
    this.stopRiser();
  }
}
