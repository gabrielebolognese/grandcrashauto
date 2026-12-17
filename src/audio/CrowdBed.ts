import type { SfxBank } from './bakes';
import type { Mixer } from './Mixer';
import { setSmooth } from './Voices';

/**
 * C04 · the crowd beds: one pink-noise loop through two formant banks. PANIC = a high wavering "aaah" of many voices
 * (formants ~950 / 1550 / 3100 Hz, a fast random flutter) that swells with how many people a blast startled and how
 * close; CHEER = a lower "hey / whoo" (650 / 1100 / 2500 Hz) that rises in swells while a concert / stand cheers or does
 * the wave. Both decay on their own; built on first use (~0 CPU while silent). Non-positional (ambience bus).
 */
const PF = [950, 1550, 3100];
const CF = [650, 1100, 2500];

export class CrowdBed {
  private nodes: AudioNode[] = [];
  private srcs: AudioScheduledSourceNode[] = [];
  private panicG: GainNode | null = null;
  private cheerG: GainNode | null = null;
  private panicF: BiquadFilterNode[] = [];
  private cheerF: BiquadFilterNode[] = [];
  private built = false;
  private panicK = 0;
  private cheerK = 0;
  private cheerT = 0;
  private t = 0;
  private flutterT = 0;

  constructor(private ac: AudioContext, private mixer: Mixer, private bank: SfxBank) {}

  private build(): boolean {
    const { ac, bank } = this;
    if (!bank.pink) return false;
    const src = ac.createBufferSource();
    src.buffer = bank.pink;
    src.loop = true;
    src.start(0, Math.random() * Math.max(0, bank.pink.duration - 0.5));
    this.srcs.push(src);
    this.nodes.push(src);
    const bank3 = (fs: number[], qs: number[], gs: number[], out: BiquadFilterNode[]): GainNode => {
      const g = ac.createGain();
      g.gain.value = 0;
      for (let i = 0; i < fs.length; i++) {
        const f = ac.createBiquadFilter();
        f.type = 'bandpass';
        f.frequency.value = fs[i];
        f.Q.value = qs[i];
        const fg = ac.createGain();
        fg.gain.value = gs[i];
        src.connect(f).connect(fg).connect(g);
        out.push(f);
        this.nodes.push(f, fg);
      }
      g.connect(this.mixer.buses.ambience.input);
      this.nodes.push(g);
      return g;
    };
    this.panicG = bank3(PF, [5, 6, 7], [1, 0.75, 0.35], this.panicF);
    this.cheerG = bank3(CF, [4, 5, 6], [1, 0.7, 0.3], this.cheerF);
    this.built = true;
    return true;
  }

  /** A blast startled `count` people `dist` m from the camera (npcStartled). */
  panic(dist: number, count: number): void {
    const k = Math.min(1, Math.sqrt(Math.max(0, count) / 120)) / (1 + Math.max(0, dist - 40) / 140);
    this.panicK = Math.min(1.2, Math.max(this.panicK, k) + k * 0.25);
  }

  /** C08 · the cabin scream bed of a falling plane (level 0..1, fed ~10 Hz; it decays on its own when the feed stops). */
  scream(level: number): void {
    this.panicK = Math.min(1.2, Math.max(this.panicK, level * 1.1));
  }

  /** A crowd cheers (`count` people, `dist` m, for `seconds`). */
  cheer(dist: number, count: number, seconds: number): void {
    const k = Math.min(1, Math.sqrt(Math.max(0, count) / 150)) / (1 + Math.max(0, dist - 60) / 220);
    this.cheerK = Math.max(this.cheerK, k);
    this.cheerT = Math.max(this.cheerT, seconds);
  }

  /** rdt = real seconds; level 0..1 (CONFIG.features.crowds2 / mute). */
  update(rdt: number, level: number): void {
    if (!this.built) {
      if (this.panicK < 0.02 && this.cheerK < 0.02) return;
      if (!this.build()) return;
    }
    const ac = this.ac;
    this.t += rdt;
    this.cheerT -= rdt;
    this.panicK *= Math.exp(-rdt / 3.2);
    if (this.cheerT <= 0) this.cheerK *= Math.exp(-rdt / 1.2);
    this.flutterT -= rdt;
    if (this.flutterT <= 0) {
      // the crowd wavers: new random formant / level targets ~6 times a second
      this.flutterT = 0.12 + Math.random() * 0.1;
      const p = this.panicK, c = this.cheerK;
      const swell = 0.75 + 0.25 * Math.sin(this.t * 2.1) + 0.15 * Math.sin(this.t * 5.3);
      setSmooth(ac, this.panicG!.gain, level * 0.22 * p * (0.8 + Math.random() * 0.4), 0.08, 1e-4);
      setSmooth(ac, this.cheerG!.gain, level * 0.2 * c * swell * (0.85 + Math.random() * 0.3), 0.12, 1e-4);
      for (let i = 0; i < 3; i++) {
        setSmooth(ac, this.panicF[i].frequency, PF[i] * (0.9 + Math.random() * 0.25), 0.1, 1);
        setSmooth(ac, this.cheerF[i].frequency, CF[i] * (0.92 + Math.random() * 0.16) * (0.95 + 0.1 * swell), 0.14, 1);
      }
    }
  }

  dispose(): void {
    for (const s of this.srcs) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    for (const n of this.nodes) n.disconnect();
    this.nodes = [];
    this.srcs = [];
    this.panicF = [];
    this.cheerF = [];
    this.built = false;
  }
}
