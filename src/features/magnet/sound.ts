import type { GameContext } from '../../game/contracts';
import { audioOut, glide } from '../fleet/special/audio';
import { clankSound } from '../absurd/sound';

/**
 * Y08 · the magnet's voice (WebAudio fallback on the sfx bus, TODO(F11) may voice it): a 50 Hz electrical hum
 * (two detuned saws through a low-pass) while ON, rising in pitch and brightness as M / ALT charges the
 * supermagnet, a crackling hiss while super, and a high "singing cable" whine when a load is too heavy.
 */
export class MagnetHum {
  private ac: AudioContext | null = null;
  private oscA: OscillatorNode | null = null;
  private oscB: OscillatorNode | null = null;
  private sing: OscillatorNode | null = null;
  private lp: BiquadFilterNode | null = null;
  private gain: GainNode | null = null;
  private singGain: GainNode | null = null;
  private failed = false;

  constructor(private ctx: GameContext) {}

  private ensure(): boolean {
    if (this.ac) return true;
    if (this.failed) return false;
    const o = audioOut(this.ctx);
    if (!o) return false;
    try {
      const { ac, dest } = o;
      const g = ac.createGain();
      g.gain.value = 0;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 400;
      lp.Q.value = 4;
      const a = ac.createOscillator();
      a.type = 'sawtooth';
      a.frequency.value = 50;
      const b = ac.createOscillator();
      b.type = 'sawtooth';
      b.frequency.value = 100.6;
      a.connect(lp);
      b.connect(lp);
      lp.connect(g).connect(dest);
      const s = ac.createOscillator();
      s.type = 'sine';
      s.frequency.value = 1400;
      const sg = ac.createGain();
      sg.gain.value = 0;
      s.connect(sg).connect(dest);
      a.start();
      b.start();
      s.start();
      this.ac = ac;
      this.oscA = a;
      this.oscB = b;
      this.sing = s;
      this.lp = lp;
      this.gain = g;
      this.singGain = sg;
      return true;
    } catch {
      this.failed = true;
      return false;
    }
  }

  update(_realDt: number, on: boolean, sup: boolean, charge: number, strain: number, held: number): void {
    if (!on && charge <= 0 && !this.ac) return;
    if (!this.ensure()) return;
    const ac = this.ac!;
    const k = sup ? 1 : charge;
    const base = 50 * (1 + k * 3);
    glide(this.oscA!.frequency, base, ac, 0.08);
    glide(this.oscB!.frequency, base * 2.012, ac, 0.08);
    glide(this.lp!.frequency, 300 + k * 2200 + held * 40, ac, 0.08);
    const vol = on || charge > 0 ? 0.05 + k * 0.09 + Math.min(0.04, held * 0.008) : 0;
    glide(this.gain!.gain, vol, ac, 0.06, 0.001);
    const s = Math.min(1, Math.max(0, strain - 0.6) * 1.5);
    glide(this.sing!.frequency, 1100 + s * 900, ac, 0.2);
    glide(this.singGain!.gain, on ? s * 0.035 : 0, ac, 0.1, 0.0005);
  }

  click(on: boolean): void {
    clankSound(this.ctx, on ? 0.5 : 0.35);
  }

  overload(): void {
    clankSound(this.ctx, 1.2);
  }

  dispose(): void {
    try {
      this.oscA?.stop();
      this.oscB?.stop();
      this.sing?.stop();
      this.gain?.disconnect();
      this.singGain?.disconnect();
    } catch {
      /* already stopped */
    }
    this.ac = null;
    this.oscA = this.oscB = this.sing = null;
  }
}
