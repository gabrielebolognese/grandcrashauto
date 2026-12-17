import type { SfxBank } from '../bakes';
import type { Mixer } from '../Mixer';
import { setSmooth } from '../Voices';

/**
 * T8-N07 · Human Tide sound (IAudio.cineTide): the sea of people as one living bed.
 *  - ROAR: pink noise through a formant bank ("aaah" of thousands, 720 / 1180 / 2450 Hz) whose gain follows the people
 *    within ~150 m of the camera and whose brightness (formants + a highpass shelf) follows the front's speed;
 *  - FOOTFALL: brown noise lowpassed to ~110 Hz, amplitude-modulated at the running cadence (~2.6 Hz with jitter): the
 *    rumble of 20 000 feet, scaled by the count;
 *  - CHANT: while a facade is being climbed, the roar is gated into a call / response ("HEY … HO") at ~0.8 Hz;
 *  - screams on hits and the cheer when you surf go through the C04 crowd bed (callbacks, same vocal budget).
 * Non-positional (ambience bus); built on first feed, ~0 CPU while silent. The tide feature calls feed() every frame.
 */
const RF = [720, 1180, 2450];

export class TideSounds {
  private nodes: AudioNode[] = [];
  private srcs: AudioScheduledSourceNode[] = [];
  private roarG: GainNode | null = null;
  private roarF: BiquadFilterNode[] = [];
  private footG: GainNode | null = null;
  private footLp: BiquadFilterNode | null = null;
  private built = false;
  private level = 0;
  private speed = 0;
  private climb = 0;
  private fed = 0;
  private t = 0;
  private flutterT = 0;
  private stats = { level: 0, speed: 0, chant: 0 };

  constructor(
    private ac: AudioContext,
    private mixer: Mixer,
    private bank: SfxBank,
    private panicCb: (dist: number, count: number) => void,
    private cheerCb: (dist: number, count: number, seconds: number) => void,
  ) {}

  private build(): boolean {
    const { ac, bank } = this;
    if (!bank.pink || !bank.brown) return false;
    const pink = ac.createBufferSource();
    pink.buffer = bank.pink;
    pink.loop = true;
    pink.start(0, Math.random() * Math.max(0, bank.pink.duration - 0.5));
    const brown = ac.createBufferSource();
    brown.buffer = bank.brown;
    brown.loop = true;
    brown.start(0, Math.random() * Math.max(0, bank.brown.duration - 0.5));
    this.srcs.push(pink, brown);
    this.nodes.push(pink, brown);
    const out = this.mixer.buses.ambience.input;
    const rg = ac.createGain();
    rg.gain.value = 0;
    const qs = [4, 5, 6], gs = [1, 0.7, 0.32];
    for (let i = 0; i < 3; i++) {
      const f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = RF[i];
      f.Q.value = qs[i];
      const fg = ac.createGain();
      fg.gain.value = gs[i];
      pink.connect(f).connect(fg).connect(rg);
      this.roarF.push(f);
      this.nodes.push(f, fg);
    }
    rg.connect(out);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 110;
    lp.Q.value = 0.9;
    const fg = ac.createGain();
    fg.gain.value = 0;
    brown.connect(lp).connect(fg).connect(out);
    this.nodes.push(rg, lp, fg);
    this.roarG = rg;
    this.footG = fg;
    this.footLp = lp;
    this.built = true;
    return true;
  }

  /** Every frame from the tide: people within ~150 m (weighted), mean front speed (m/s), climbers now. */
  feed(near: number, speed: number, climbing: number): void {
    this.level = Math.min(1.2, Math.sqrt(Math.max(0, near) / 3000));
    this.speed = speed;
    this.climb = climbing;
    this.fed = 0.5;
  }

  /** People hit (vehicle / blast) `dist` m from the camera. */
  hit(dist: number, count: number): void {
    this.panicCb(dist, Math.min(400, count * 6 + 20));
  }

  /** You are carried: the people under you cheer. */
  surf(): void {
    this.cheerCb(0, 300, 4);
  }

  /** The tower comes down: the whole sea screams. */
  topple(dist: number): void {
    this.panicCb(dist, 600);
  }

  /** rdt = real s; on = the world simulates (driving). */
  update(rdt: number, on: boolean): void {
    this.fed -= rdt;
    if (this.fed <= 0 || !on) this.level *= Math.exp(-rdt / 0.8);
    if (!this.built) {
      if (this.level < 0.02) return;
      if (!this.build()) return;
    }
    const ac = this.ac;
    this.t += rdt;
    this.flutterT -= rdt;
    if (this.flutterT > 0) return;
    this.flutterT = 0.07 + Math.random() * 0.06;
    const L = this.level;
    const sp = Math.min(1, this.speed / 7);
    // the chant: gated call / response while they climb
    const ch = this.climb > 30 ? Math.min(1, this.climb / 400) : 0;
    const ph = (this.t * 0.8) % 1;
    const gate = ph < 0.22 ? 1 : ph > 0.5 && ph < 0.68 ? 0.8 : 0.25;
    const chant = 1 - ch + ch * gate;
    const swell = 0.85 + 0.15 * Math.sin(this.t * 1.7) + 0.08 * Math.sin(this.t * 4.1);
    setSmooth(ac, this.roarG!.gain, L * 0.2 * (0.6 + 0.6 * sp) * swell * chant * (0.9 + Math.random() * 0.2), ch > 0 ? 0.03 : 0.1, 1e-4);
    const bright = 0.9 + 0.35 * sp + (ch > 0 && gate > 0.7 ? 0.15 : 0);
    for (let i = 0; i < 3; i++) setSmooth(ac, this.roarF[i].frequency, RF[i] * bright * (0.93 + Math.random() * 0.14), 0.1, 1);
    // footfall: amplitude at the running cadence
    const cad = Math.abs(Math.sin(this.t * Math.PI * (2.4 + 0.5 * sp)));
    setSmooth(ac, this.footG!.gain, L * 0.5 * (0.35 + 0.65 * sp) * (0.6 + 0.4 * cad), 0.05, 1e-4);
    setSmooth(ac, this.footLp!.frequency, 90 + 70 * sp, 0.2, 1);
    this.stats.level = Math.round(L * 100) / 100;
    this.stats.speed = Math.round(this.speed * 10) / 10;
    this.stats.chant = Math.round(ch * 100) / 100;
  }

  state(): { level: number; speed: number; chant: number } {
    return this.stats;
  }

  clear(): void {
    this.level = 0;
    this.climb = 0;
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
    this.roarF = [];
    this.built = false;
  }
}
