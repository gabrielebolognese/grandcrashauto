import type { SfxBank } from '../bakes';
import type { Mixer } from '../Mixer';
import type { Sfx } from '../Sfx';
import { setSmooth, type Vec3Like } from '../Voices';

/**
 * T8-N04 · Groundbreaker sound (IAudio.cineGround): the earth tearing open (Sfx.groundTear), the rock groan while the
 * hero holds a slab (a held brown-noise bed whose pitch follows the wobble), the whoosh of the throw, the crunch of
 * the landing / shatter. The held bed is built on first use (two looping sources, ~0 CPU when silent).
 */
export class GroundSounds {
  private nodes: AudioNode[] = [];
  private srcs: AudioScheduledSourceNode[] = [];
  private lp: BiquadFilterNode | null = null;
  private gain: GainNode | null = null;
  private grit: GainNode | null = null;
  private built = false;
  private level = 0;
  stats = { tears: 0, whooshes: 0, crunches: 0 };

  constructor(private ac: AudioContext, private mixer: Mixer, private sfx: Sfx, private bank: SfxBank) {}

  tear(pos: Vec3Like, k: number): void {
    this.stats.tears++;
    this.sfx.groundTear(pos, k);
    this.sfx.subRumble(pos, 2 + k * 2, 0.6 + 0.3 * k, 80, 6000);
  }

  whoosh(pos: Vec3Like, k: number): void {
    this.stats.whooshes++;
    this.sfx.slabWhoosh(pos, k);
  }

  crunch(pos: Vec3Like, k: number): void {
    this.stats.crunches++;
    this.sfx.slabCrunch(pos, k);
    this.sfx.subRumble(pos, 3 + k * 2, 0.8, 120, 9000);
    this.sfx.debrisTail(pos, 'stone', Math.min(1.5, k), 3 + k * 2, 0.7, 60, 4000, false);
  }

  /** The held groan: level 0..1 (0 = silent), wobble 0..1 raises the pitch and the grit. Call every frame. */
  hold(level: number, wobble: number): void {
    if (!this.built) {
      if (level <= 0) return;
      if (!this.build()) return;
    }
    if (level === 0 && this.level === 0) return;
    this.level = level;
    const ac = this.ac;
    const w = Math.max(0, Math.min(1, wobble));
    setSmooth(ac, this.gain!.gain, level * (0.22 + 0.25 * w), 0.15, 1e-3);
    setSmooth(ac, this.lp!.frequency, 90 + 260 * w, 0.2, 1);
    setSmooth(ac, this.grit!.gain, level * (0.03 + 0.12 * w), 0.1, 1e-3);
  }

  private build(): boolean {
    const { ac, bank } = this;
    if (!bank.brown || !bank.pink) return false;
    const loop = (b: AudioBuffer) => {
      const s = ac.createBufferSource();
      s.buffer = b;
      s.loop = true;
      s.start(0, Math.random() * Math.max(0, b.duration - 0.5));
      this.srcs.push(s);
      this.nodes.push(s);
      return s;
    };
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 120;
    lp.Q.value = 2.2;
    const gain = ac.createGain();
    gain.gain.value = 0;
    loop(bank.brown).connect(lp).connect(gain).connect(this.mixer.buses.sfx.input);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 2400;
    bp.Q.value = 1.4;
    const grit = ac.createGain();
    grit.gain.value = 0;
    loop(bank.pink).connect(bp).connect(grit).connect(this.mixer.buses.sfx.input);
    this.nodes.push(lp, gain, bp, grit);
    this.lp = lp;
    this.gain = gain;
    this.grit = grit;
    this.built = true;
    return true;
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
    this.built = false;
  }
}
