import type { SfxBank } from '../bakes';
import type { Mixer } from '../Mixer';
import type { Sfx } from '../Sfx';
import { setSmooth, type Vec3Like } from '../Voices';

/**
 * T8-N08 · Maelstrom sound (IAudio.cineVortex): the held roar of the ki cyclone (three filtered noise bands: a brown
 * rumble, a pink body, a whistling high band whose pitch climbs with the spin), levelled by the camera distance, through
 * our own low-pass (the EYE pulls it down to 400 Hz: the muffled roar), debris clatter grains by what is caught
 * (metal / glass / stone), the spin-up swell, the Burst / Drop / Spear one-shots (the Spear's whine is a saw sweep).
 * The bed is built on first use (3 looping sources, ~0 CPU when silent).
 */
export class VortexSounds {
  private nodes: AudioNode[] = [];
  private srcs: AudioScheduledSourceNode[] = [];
  private out: BiquadFilterNode | null = null;
  private gLow: GainNode | null = null;
  private gMid: GainNode | null = null;
  private gHigh: GainNode | null = null;
  private bpMid: BiquadFilterNode | null = null;
  private bpHigh: BiquadFilterNode | null = null;
  private built = false;
  private level = 0;
  private clatterT = 0;
  stats = { spinUps: 0, bursts: 0, spears: 0, drops: 0, clatters: 0 };

  constructor(private ac: AudioContext, private mixer: Mixer, private sfx: Sfx, private bank: SfxBank) {}

  /**
   * Per frame. level 0..1 (already distance-weighted by the caller; 0 = silent), spin 0..1 (pitch), muffle 0..1 (the
   * eye: low-pass 8 kHz → 400 Hz).
   */
  roar(level: number, spin: number, muffle: number): void {
    if (!this.built) {
      if (level <= 0) return;
      if (!this.build()) return;
    }
    if (level === 0 && this.level === 0) return;
    this.level = level;
    const ac = this.ac;
    const s = Math.max(0, Math.min(1, spin));
    setSmooth(ac, this.gLow!.gain, level * 0.32, 0.2, 1e-3);
    setSmooth(ac, this.gMid!.gain, level * (0.12 + 0.12 * s), 0.2, 1e-3);
    setSmooth(ac, this.gHigh!.gain, level * (0.02 + 0.07 * s) * (1 - muffle * 0.8), 0.2, 1e-3);
    setSmooth(ac, this.bpMid!.frequency, 260 + 420 * s, 0.3, 1);
    setSmooth(ac, this.bpHigh!.frequency, 900 + 1700 * s, 0.3, 1);
    setSmooth(ac, this.out!.frequency, 8000 - (8000 - 400) * Math.max(0, Math.min(1, muffle)), muffle > 0.5 ? 0.35 : 0.06, 1);
  }

  /** The cyclone forming: a swell + the earth answering. k = size (0.3..2). */
  spinUp(pos: Vec3Like, k: number): void {
    this.stats.spinUps++;
    this.sfx.slabWhoosh(pos, Math.min(1.5, 0.6 + k * 0.4));
    this.sfx.subRumble(pos, 2.4 + k, 0.5 + 0.2 * k, 80, 6000);
  }

  /** Clatter grains of what the wall is eating (≤ 6 / s). */
  clatter(pos: Vec3Like, kind: string, dt: number): void {
    this.clatterT -= dt;
    if (this.clatterT > 0) return;
    this.clatterT = 0.17 + Math.random() * 0.12;
    this.stats.clatters++;
    const mat = kind === 'metal' || kind === 'plane' ? 'metal' : kind === 'glass' ? 'crystal' : kind === 'person' ? 'soft' : 'concrete';
    this.sfx.debrisTail(pos, mat, 0.4, 1, 0.35, 40, 1800, kind === 'glass');
  }

  burst(pos: Vec3Like, k: number): void {
    this.stats.bursts++;
    this.sfx.slabCrunch(pos, Math.min(1.5, k));
    this.sfx.subRumble(pos, 3 + k * 2, 0.9, 120, 9000);
    this.sfx.debrisTail(pos, 'metal', Math.min(1.5, k), 4 + k * 2, 0.7, 60, 5000, true);
  }

  drop(pos: Vec3Like, k: number): void {
    this.stats.drops++;
    this.sfx.debrisTail(pos, 'metal', Math.min(1.5, k), 3 + k, 0.55, 50, 4000, false);
    this.sfx.subRumble(pos, 1.6, 0.4, 60, 4000);
  }

  /** The Spear: a rising saw whine into a drill roar (one-shot nodes: rare). */
  spear(pos: Vec3Like, k: number): void {
    this.stats.spears++;
    this.sfx.slabWhoosh(pos, 1.5);
    const ac = this.ac;
    const t = ac.currentTime + 0.01;
    try {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(140, t);
      o.frequency.exponentialRampToValueAtTime(720 + 200 * Math.min(1, k), t + 0.45);
      o.frequency.exponentialRampToValueAtTime(260, t + 3.5);
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 900;
      bp.Q.value = 2;
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.12, t + 0.3);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 3.6);
      o.connect(bp).connect(g).connect(this.mixer.buses.sfx.input);
      o.start(t);
      o.stop(t + 3.7);
      o.onended = () => {
        o.disconnect();
        bp.disconnect();
        g.disconnect();
      };
    } catch {
      /* audio */
    }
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
    const out = ac.createBiquadFilter();
    out.type = 'lowpass';
    out.frequency.value = 8000;
    out.Q.value = 0.7;
    out.connect(this.mixer.buses.sfx.input);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 140;
    lp.Q.value = 1.2;
    const gLow = ac.createGain();
    gLow.gain.value = 0;
    loop(bank.brown).connect(lp).connect(gLow).connect(out);
    const bpMid = ac.createBiquadFilter();
    bpMid.type = 'bandpass';
    bpMid.frequency.value = 300;
    bpMid.Q.value = 0.9;
    const gMid = ac.createGain();
    gMid.gain.value = 0;
    loop(bank.pink).connect(bpMid).connect(gMid).connect(out);
    const bpHigh = ac.createBiquadFilter();
    bpHigh.type = 'bandpass';
    bpHigh.frequency.value = 1200;
    bpHigh.Q.value = 6;
    const gHigh = ac.createGain();
    gHigh.gain.value = 0;
    loop(bank.pink).connect(bpHigh).connect(gHigh).connect(out);
    this.nodes.push(out, lp, gLow, bpMid, gMid, bpHigh, gHigh);
    this.out = out;
    this.gLow = gLow;
    this.gMid = gMid;
    this.gHigh = gHigh;
    this.bpMid = bpMid;
    this.bpHigh = bpHigh;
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
