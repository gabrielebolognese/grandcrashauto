import type { GameContext } from '../../game/contracts';

/**
 * T7-N09 · the raid's synth on the game's AudioContext: siren fallback (two-tone wind-up, only when F11's siren towers
 * are missing), flak cracks / 88 mm thuds (distance-delayed d / 343 s, budget 14 / s), the guns' own thump, shrapnel
 * ticks on your airframe, the cable twang, the balloon's hydrogen whoomp, the drone of the stream (four radials per
 * bomber as one detuned chord, louder with the nearest bomber).
 */
export class RaidSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private drone: { o: OscillatorNode[]; g: GainNode; f: BiquadFilterNode } | null = null;
  private siren: { o: OscillatorNode; g: GainNode; lfo: OscillatorNode; lg: GainNode } | null = null;
  private budget = 0;
  private lastT = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.2);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.drone = null;
      this.siren = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.55;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Budget per second for one-shots (cracks). */
  private spend(): boolean {
    const a = this.ac!;
    const now = a.currentTime;
    this.budget = Math.min(14, this.budget + (now - this.lastT) * 14);
    this.lastT = now;
    if (this.budget < 1) return false;
    this.budget -= 1;
    return true;
  }

  private burstNoise(at: number, dur: number, f0: number, f1: number, q: number, gain: number, type: BiquadFilterType = 'bandpass'): void {
    const a = this.ac!;
    const src = a.createBufferSource();
    src.buffer = this.noise;
    src.playbackRate.value = 0.7 + Math.random() * 0.6;
    const f = a.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, at);
    f.frequency.exponentialRampToValueAtTime(Math.max(30, f1), at + dur);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(gain, at + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    src.connect(f);
    f.connect(g);
    g.connect(this.out!);
    src.start(at, Math.random() * 0.5, dur + 0.05);
  }

  /** A flak burst `d` m from the listener: the crack arrives d / 343 s later. */
  crack(d: number, heavy: boolean): void {
    if (d > 6000 || !this.ready() || !this.spend()) return;
    const a = this.ac!;
    const at = a.currentTime + d / 343;
    const k = Math.min(1, 900 / Math.max(120, d));
    if (d < 700) this.burstNoise(at, 0.18, 2600, 700, 0.8, 0.9 * k);
    this.burstNoise(at, heavy ? 1.6 : 0.9, heavy ? 420 : 620, 60, 0.9, (heavy ? 0.85 : 0.55) * Math.sqrt(k), 'lowpass');
  }

  /** A battery fired `d` m away (the guns' thump). */
  gun(d: number, heavy: boolean): void {
    if (d > 1500 || !this.ready() || !this.spend()) return;
    const a = this.ac!;
    const at = a.currentTime + d / 343;
    const k = Math.min(1, 140 / Math.max(25, d));
    const n = heavy ? 1 : 4;
    for (let i = 0; i < n; i++) this.burstNoise(at + i * 0.11, heavy ? 0.7 : 0.22, heavy ? 300 : 900, 50, 0.7, (heavy ? 1 : 0.6) * k, 'lowpass');
  }

  /** Shrapnel on your airframe. */
  shrapnel(n: number): void {
    if (!this.ready()) return;
    const a = this.ac!;
    for (let i = 0; i < Math.min(8, n); i++) this.burstNoise(a.currentTime + Math.random() * 0.25, 0.03, 4200 + Math.random() * 3000, 2000, 3, 0.35);
  }

  /** The steel cable: a twang sliding down + a metallic ring. */
  twang(d: number): void {
    if (d > 3000 || !this.ready()) return;
    const a = this.ac!;
    const at = a.currentTime + d / 343;
    const k = Math.min(1, 300 / Math.max(40, d));
    const o = a.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(420, at);
    o.frequency.exponentialRampToValueAtTime(70, at + 1.4);
    const f = a.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 6;
    f.frequency.setValueAtTime(1800, at);
    f.frequency.exponentialRampToValueAtTime(300, at + 1.4);
    const g = a.createGain();
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(0.6 * k, at + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, at + 1.6);
    o.connect(f);
    f.connect(g);
    g.connect(this.out!);
    o.start(at);
    o.stop(at + 1.7);
    this.burstNoise(at, 0.25, 6000, 1500, 2, 0.5 * k);
  }

  /** A balloon going up: the hydrogen whoomp. */
  whoomp(d: number): void {
    if (d > 5000 || !this.ready()) return;
    const a = this.ac!;
    const at = a.currentTime + d / 343;
    const k = Math.min(1, 600 / Math.max(80, d));
    this.burstNoise(at, 2.2, 260, 40, 0.6, 0.9 * Math.sqrt(k), 'lowpass');
  }

  /** Every frame: the drone of the stream (nearest bomber distance, −1 = none) + the siren fallback. */
  update(nearest: number, bombers: number, siren: boolean): void {
    if (!this.ready()) return;
    const a = this.ac!;
    const want = nearest >= 0 ? Math.min(1, (bombers / 12) * (2500 / Math.max(1200, nearest))) * 0.35 : 0;
    if (want > 0.002 && !this.drone) {
      const g = a.createGain();
      g.gain.value = 0;
      const f = a.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 260;
      const o: OscillatorNode[] = [];
      for (const hz of [54, 55.3, 81.4, 82.9, 108.7]) {
        const x = a.createOscillator();
        x.type = 'sawtooth';
        x.frequency.value = hz;
        x.connect(f);
        x.start();
        o.push(x);
      }
      f.connect(g);
      g.connect(this.out!);
      this.drone = { o, g, f };
    }
    if (this.drone) {
      this.drone.g.gain.setTargetAtTime(want, a.currentTime, 0.8);
      if (want <= 0.002 && this.drone.g.gain.value < 0.003) {
        for (const x of this.drone.o) x.stop();
        this.drone.g.disconnect();
        this.drone = null;
      }
    }
    if (siren && !this.siren) {
      const o = a.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = 420;
      const lfo = a.createOscillator();
      lfo.frequency.value = 0.12;
      const lg = a.createGain();
      lg.gain.value = 160;
      lfo.connect(lg);
      lg.connect(o.frequency);
      const g = a.createGain();
      g.gain.value = 0;
      const f = a.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 600;
      f.Q.value = 1.2;
      o.connect(f);
      f.connect(g);
      g.connect(this.out!);
      o.start();
      lfo.start();
      g.gain.setTargetAtTime(0.16, a.currentTime, 3);
      this.siren = { o, g, lfo, lg };
    } else if (!siren && this.siren) {
      const s = this.siren;
      this.siren = null;
      s.g.gain.setTargetAtTime(0, a.currentTime, 1.5);
      s.o.frequency.setTargetAtTime(90, a.currentTime, 2);
      s.o.stop(a.currentTime + 6);
      s.lfo.stop(a.currentTime + 6);
    }
  }

  dispose(): void {
    if (this.drone) for (const x of this.drone.o) x.stop();
    if (this.siren) {
      this.siren.o.stop();
      this.siren.lfo.stop();
    }
    this.drone = null;
    this.siren = null;
    this.out?.disconnect();
  }
}
