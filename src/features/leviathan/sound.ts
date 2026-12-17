import type { GameContext } from '../../game/contracts';

/**
 * T7-N07 · the Leviathan's synth on the game's AudioContext: the eight-turbofan drone (a low detuned roar + the fan
 * whine climbing with the spool), the PAR roar (a broad noise band while the nacelles blow into the cushion), hull
 * slaps on the waves, the sand / asphalt grind of the slide, the skip boom and the long engine groan on beaching.
 */
export class LevSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private drone: { a: OscillatorNode; b: OscillatorNode; w: OscillatorNode; g: GainNode; wg: GainNode; f: BiquadFilterNode } | null = null;
  private roar: { src: AudioBufferSourceNode; g: GainNode; f: BiquadFilterNode } | null = null;
  private grind: { src: AudioBufferSourceNode; g: GainNode; f: BiquadFilterNode } | null = null;
  private slapT = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.5);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.drone = null;
      this.roar = null;
      this.grind = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * 0.5;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  private loopNoise(type: BiquadFilterType, freq: number, q: number): { src: AudioBufferSourceNode; g: GainNode; f: BiquadFilterNode } {
    const a = this.ac!;
    const src = a.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const f = a.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = a.createGain();
    g.gain.value = 0;
    src.connect(f);
    f.connect(g);
    g.connect(this.out!);
    src.start();
    return { src, g, f };
  }

  /**
   * Every frame: on = the player flies one; spool / blow 0..1; speed m/s; inWater = the hull is in the sea; slide =
   * sliding (speed), hard = on asphalt.
   */
  update(realDt: number, on: boolean, spool: number, blow: number, speed: number, inWater: boolean, slide: boolean, hard: boolean): void {
    if (!this.ready()) return;
    const a = this.ac!;
    const k = Math.min(1, realDt * 3);
    if (on && !this.drone) {
      const g = a.createGain();
      g.gain.value = 0;
      const f = a.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = 500;
      const o1 = a.createOscillator(), o2 = a.createOscillator(), w = a.createOscillator();
      o1.type = 'sawtooth';
      o2.type = 'sawtooth';
      w.type = 'triangle';
      o1.frequency.value = 55;
      o2.frequency.value = 56.3;
      w.frequency.value = 700;
      const wg = a.createGain();
      wg.gain.value = 0;
      o1.connect(f);
      o2.connect(f);
      f.connect(g);
      w.connect(wg);
      wg.connect(g);
      g.connect(this.out!);
      o1.start();
      o2.start();
      w.start();
      this.drone = { a: o1, b: o2, w, g, wg, f };
      this.roar = this.loopNoise('bandpass', 420, 0.6);
      this.grind = this.loopNoise('lowpass', 260, 0.8);
    }
    const d = this.drone;
    if (!d) return;
    const want = on ? 0.06 + 0.16 * spool : 0;
    d.g.gain.value += (want - d.g.gain.value) * k;
    d.a.frequency.value = 48 + 30 * spool;
    d.b.frequency.value = 49.3 + 31 * spool;
    d.f.frequency.value = 380 + 700 * spool;
    d.w.frequency.value = 600 + 1300 * spool;
    d.wg.gain.value += ((on ? 0.05 * spool : 0) - d.wg.gain.value) * k;
    if (this.roar) this.roar.g.gain.value += ((on ? 0.32 * blow * spool + 0.06 * Math.min(1, speed / 120) : 0) - this.roar.g.gain.value) * k;
    if (this.grind) {
      this.grind.f.frequency.value = hard ? 900 : 260;
      this.grind.g.gain.value += ((on && slide ? Math.min(0.6, 0.15 + speed / 80) : 0) - this.grind.g.gain.value) * k;
    }
    // hull slaps on the waves
    if (on && inWater && speed > 4) {
      this.slapT -= realDt * (0.6 + speed / 20);
      if (this.slapT <= 0) {
        this.slapT = 0.6 + Math.random() * 0.9;
        this.thump(0.18 + Math.min(0.4, speed / 100), 90, 0.25);
      }
    }
    if (!on && d.g.gain.value < 0.002) this.stopLoops();
  }

  private thump(vol: number, hz: number, len: number): void {
    const a = this.ac!;
    const t = a.currentTime;
    const n = a.createBufferSource();
    n.buffer = this.noise;
    const lp = a.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = hz * 4;
    const g = a.createGain();
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + len);
    n.connect(lp);
    lp.connect(g);
    g.connect(this.out!);
    n.start(t, Math.random());
    n.stop(t + len + 0.05);
  }

  /** The skip boom (k 0..1). */
  boom(k: number): void {
    if (!this.ready()) return;
    const a = this.ac!;
    const t = a.currentTime;
    const o = a.createOscillator();
    const g = a.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(90, t);
    o.frequency.exponentialRampToValueAtTime(28, t + 0.9);
    g.gain.setValueAtTime(0.9 * k, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 1.3);
    o.connect(g);
    g.connect(this.out!);
    o.start(t);
    o.stop(t + 1.4);
    this.thump(0.7 * k, 160, 0.9);
  }

  /** The long groan of the engines spooling down on the beach. */
  groan(): void {
    if (!this.ready()) return;
    const a = this.ac!;
    const t = a.currentTime;
    for (const f0 of [130, 197]) {
      const o = a.createOscillator();
      const g = a.createGain();
      const lp = a.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 700;
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(f0, t);
      o.frequency.exponentialRampToValueAtTime(f0 * 0.22, t + 5);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.2, t + 0.3);
      g.gain.exponentialRampToValueAtTime(0.001, t + 5.5);
      o.connect(lp);
      lp.connect(g);
      g.connect(this.out!);
      o.start(t);
      o.stop(t + 5.6);
    }
  }

  private stopLoops(): void {
    try {
      this.drone?.a.stop();
      this.drone?.b.stop();
      this.drone?.w.stop();
      this.drone?.g.disconnect();
      this.roar?.src.stop();
      this.roar?.g.disconnect();
      this.grind?.src.stop();
      this.grind?.g.disconnect();
    } catch {
      /* stopped */
    }
    this.drone = null;
    this.roar = null;
    this.grind = null;
  }

  dispose(): void {
    this.stopLoops();
    try {
      this.out?.disconnect();
    } catch {
      /* gone */
    }
  }
}
