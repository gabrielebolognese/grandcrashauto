import type { SfxBank } from './bakes';
import type { Mixer } from './Mixer';
import { setSmooth } from './Voices';

/**
 * H01 · the wind rush while you are the ki hero: a pink-noise band that opens and climbs with speed, a brown
 * rumble that swells past the sound barrier. Built on first use (two looping sources, ~0 CPU when silent).
 */
export class HeroWind {
  private nodes: AudioNode[] = [];
  private srcs: AudioScheduledSourceNode[] = [];
  private band: BiquadFilterNode | null = null;
  private gain: GainNode | null = null;
  private rumble: GainNode | null = null;
  private built = false;

  constructor(private ac: AudioContext, private mixer: Mixer, private bank: SfxBank) {}

  private build(): boolean {
    const { ac, bank } = this;
    if (!bank.pink || !bank.brown) return false;
    const loop = (b: AudioBuffer) => {
      const s = ac.createBufferSource();
      s.buffer = b;
      s.loop = true;
      s.start(0, Math.random() * Math.max(0, b.duration - 0.5));
      this.srcs.push(s);
      this.nodes.push(s);
      return s;
    };
    const band = ac.createBiquadFilter();
    band.type = 'bandpass';
    band.frequency.value = 500;
    band.Q.value = 0.8;
    const gain = ac.createGain();
    gain.gain.value = 0;
    loop(bank.pink).connect(band).connect(gain).connect(this.mixer.buses.sfx.input);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 160;
    const rumble = ac.createGain();
    rumble.gain.value = 0;
    loop(bank.brown).connect(lp).connect(rumble).connect(this.mixer.buses.sfx.input);
    this.nodes.push(band, gain, lp, rumble);
    this.band = band;
    this.gain = gain;
    this.rumble = rumble;
    this.built = true;
    return true;
  }

  /** speed m/s of the hero (0 = not the hero / silent), level 0..1. */
  update(speed: number, level: number): void {
    if (!this.built) {
      if (speed < 3 || level <= 0) return;
      if (!this.build()) return;
    }
    const ac = this.ac;
    const k = Math.min(1, Math.max(0, (speed - 4) / 160));
    const sup = Math.min(1, Math.max(0, (speed - 280) / 220));
    setSmooth(ac, this.gain!.gain, level * (0.08 + 0.55 * Math.sqrt(k)) * (speed > 3 ? 1 : 0), 0.12, 1e-3);
    setSmooth(ac, this.band!.frequency, 380 + 2600 * k + 1200 * sup, 0.15, 1);
    setSmooth(ac, this.rumble!.gain, level * (0.15 * k + 0.6 * sup), 0.2, 1e-3);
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
