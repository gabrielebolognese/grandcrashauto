import type { GameContext } from '../../game/contracts';

/**
 * P05 · rotor sound on the game's AudioContext (no assets): the deep blade thud = band-passed noise amplitude-modulated
 * at the blade-passage rate, a turbine whine on top, a warning horn (spin-out / engine out) and a metal crunch (blade
 * strike). One voice: the heli you fly, else the nearest one with its rotor turning. Params glide (setTargetAtTime).
 */
export class HeliSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voice: {
    src: AudioBufferSourceNode; bp: BiquadFilterNode; am: GainNode; lfo: OscillatorNode; depth: GainNode; master: GainNode;
    whine: OscillatorNode; wlp: BiquadFilterNode; wg: GainNode; thump: OscillatorNode; tg: GainNode;
  } | null = null;
  private warnT = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      this.voice = null;
      this.noise = null;
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    return true;
  }

  private noiseBuf(): AudioBuffer {
    const ac = this.ac!;
    if (!this.noise) {
      const n = ac.sampleRate * 2;
      this.noise = ac.createBuffer(1, n, ac.sampleRate);
      const d = this.noise.getChannelData(0);
      let b = 0;
      for (let i = 0; i < n; i++) {
        b = 0.97 * b + 0.03 * (Math.random() * 2 - 1); // brown-ish
        d[i] = b * 6;
      }
    }
    return this.noise;
  }

  /** rpm 0..1, blade passage Hz, level 0..1 (distance), stress 0..1 (spin-out wobble). level 0 = off. */
  rotor(level: number, rpm: number, bladeHz: number, heavy: boolean, stress: number): void {
    if (level <= 0.001 || rpm < 0.03) {
      if (this.voice && this.ac) {
        const v = this.voice;
        const t = this.ac.currentTime;
        v.master.gain.setTargetAtTime(0, t, 0.3);
        this.voice = null;
        for (const n of [v.src, v.lfo, v.whine, v.thump]) n.stop(t + 1.5);
      }
      return;
    }
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.voice) {
      const src = ac.createBufferSource();
      src.buffer = this.noiseBuf();
      src.loop = true;
      const bp = ac.createBiquadFilter();
      bp.type = 'lowpass';
      bp.Q.value = 0.9;
      const am = ac.createGain();
      am.gain.value = 0.5;
      const lfo = ac.createOscillator();
      lfo.type = 'sawtooth';
      const depth = ac.createGain();
      depth.gain.value = 0.5;
      lfo.connect(depth);
      depth.connect(am.gain);
      const master = ac.createGain();
      master.gain.value = 0;
      src.connect(bp);
      bp.connect(am);
      am.connect(master);
      const whine = ac.createOscillator();
      whine.type = 'sawtooth';
      const wlp = ac.createBiquadFilter();
      wlp.type = 'bandpass';
      wlp.Q.value = 6;
      const wg = ac.createGain();
      wg.gain.value = 0;
      whine.connect(wlp);
      wlp.connect(wg);
      wg.connect(master);
      const thump = ac.createOscillator();
      thump.type = 'sine';
      const tg = ac.createGain();
      tg.gain.value = 0;
      thump.connect(tg);
      tg.connect(master);
      lfo.connect(tg.gain);
      master.connect(this.out!);
      src.start();
      lfo.start();
      whine.start();
      thump.start();
      this.voice = { src, bp, am, lfo, depth, master, whine, wlp, wg, thump, tg };
    }
    const v = this.voice;
    const t = ac.currentTime;
    const hz = Math.max(1, bladeHz * rpm);
    v.lfo.frequency.setTargetAtTime(hz * (1 + stress * 0.25 * Math.sin(t * 9)), t, 0.08);
    v.bp.frequency.setTargetAtTime((heavy ? 260 : 380) + 500 * rpm, t, 0.1);
    v.depth.gain.setTargetAtTime(0.45 + 0.1 * rpm, t, 0.1);
    v.whine.frequency.setTargetAtTime((heavy ? 900 : 1400) * (0.3 + 0.7 * rpm), t, 0.2);
    v.wlp.frequency.setTargetAtTime((heavy ? 900 : 1400) * (0.3 + 0.7 * rpm), t, 0.2);
    v.wg.gain.setTargetAtTime(0.018 * rpm, t, 0.2);
    v.thump.frequency.setTargetAtTime(heavy ? 38 : 52, t, 0.2);
    v.tg.gain.setTargetAtTime(0.16 * rpm, t, 0.15);
    v.master.gain.setTargetAtTime(level * (heavy ? 0.5 : 0.42) * Math.min(1, rpm * 1.4), t, 0.15);
  }

  /** Low/high warning horn while a failure is live (call every frame with dt). */
  warning(on: boolean, dt: number): void {
    if (!on) {
      this.warnT = 0;
      return;
    }
    this.warnT -= dt;
    if (this.warnT > 0 || !this.ready()) return;
    this.warnT = 0.9;
    const ac = this.ac!;
    const t = ac.currentTime + 0.01;
    for (let k = 0; k < 2; k++) {
      const o = ac.createOscillator();
      o.type = 'square';
      o.frequency.value = k ? 620 : 880;
      const g = ac.createGain();
      g.gain.setValueAtTime(0, t + k * 0.22);
      g.gain.linearRampToValueAtTime(0.05, t + k * 0.22 + 0.01);
      g.gain.setValueAtTime(0.05, t + k * 0.22 + 0.17);
      g.gain.linearRampToValueAtTime(0, t + k * 0.22 + 0.2);
      o.connect(g);
      g.connect(this.out!);
      o.start(t + k * 0.22);
      o.stop(t + k * 0.22 + 0.22);
    }
  }

  /** Blade strike: a screaming metal shear + crunch. */
  crunch(k: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const t = ac.currentTime + 0.01;
    const src = ac.createBufferSource();
    src.buffer = this.noiseBuf();
    const hp = ac.createBiquadFilter();
    hp.type = 'bandpass';
    hp.frequency.setValueAtTime(2400, t);
    hp.frequency.exponentialRampToValueAtTime(300, t + 0.9);
    hp.Q.value = 1.4;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.9 * k, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 1.1);
    src.connect(hp);
    hp.connect(g);
    g.connect(this.out!);
    src.start(t);
    src.stop(t + 1.2);
    for (const [f0, f1] of [[620, 140], [910, 210]] as const) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(f0, t);
      o.frequency.exponentialRampToValueAtTime(f1, t + 0.7);
      const og = ac.createGain();
      og.gain.setValueAtTime(0.08 * k, t);
      og.gain.exponentialRampToValueAtTime(0.001, t + 0.8);
      o.connect(og);
      og.connect(this.out!);
      o.start(t);
      o.stop(t + 0.85);
    }
  }

  dispose(): void {
    this.rotor(0, 0, 0, false, 0);
  }
}
