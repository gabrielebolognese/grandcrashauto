import type { SfxBank } from './bakes';
import type { Mixer } from './Mixer';
import { forgetParam, setSmooth } from './Voices';

/** What the beam sound follows (H02 `ctx.features.heroBeams`). */
export interface BeamSoundState {
  charging: boolean;
  charge: number;
  beamOn: boolean;
  beamCharge: number;
  /** Seconds fired / total (the tail fades the roar). */
  beamT: number;
  beamDur: number;
}

/**
 * H02 · the Nova Beam's held voice (centred: it is your power). Charging: two detuned saws a fifth apart climbing an
 * octave through a resonant lowpass that opens with the charge, a tremolo speeding up, a crackling hiss band and a sub
 * swelling under it. Firing: the saws drop into a buzzing roar, brown-noise thunder, a white sizzle, a heavy sub; it
 * fades over the last 0.4 s. Built on first use, torn down after 2 s of silence (0 nodes when idle).
 */
export class HeroBeamSound {
  private nodes: AudioNode[] = [];
  private srcs: AudioScheduledSourceNode[] = [];
  private params: AudioParam[] = [];
  private sawA: OscillatorNode | null = null;
  private sawB: OscillatorNode | null = null;
  private sub: OscillatorNode | null = null;
  private lfo: OscillatorNode | null = null;
  private lp: BiquadFilterNode | null = null;
  private hiss: BiquadFilterNode | null = null;
  private sawG: GainNode | null = null;
  private hissG: GainNode | null = null;
  private roarG: GainNode | null = null;
  private sizzleG: GainNode | null = null;
  private subG: GainNode | null = null;
  private trem: GainNode | null = null;
  private lfoDepth: GainNode | null = null;
  private master: GainNode | null = null;
  private idle = 0;

  constructor(private ac: AudioContext, private mixer: Mixer, private bank: SfxBank) {}

  private build(): boolean {
    const { ac, bank } = this;
    if (!bank.pink || !bank.brown || !bank.white) return false;
    const t = ac.currentTime;
    const master = ac.createGain();
    master.gain.value = 0;
    master.connect(this.mixer.buses.sfx.input);
    // saws → resonant lowpass → tremolo → master
    const sawA = ac.createOscillator();
    sawA.type = 'sawtooth';
    sawA.frequency.value = 55;
    const sawB = ac.createOscillator();
    sawB.type = 'sawtooth';
    sawB.frequency.value = 82.5;
    sawB.detune.value = 9;
    const sawG = ac.createGain();
    sawG.gain.value = 0.12;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 220;
    lp.Q.value = 4;
    const trem = ac.createGain();
    trem.gain.value = 0.75;
    const lfo = ac.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 6;
    const lfoDepth = ac.createGain();
    lfoDepth.gain.value = 0.2;
    lfo.connect(lfoDepth).connect(trem.gain);
    sawA.connect(sawG);
    sawB.connect(sawG);
    sawG.connect(lp).connect(trem).connect(master);
    // crackle / hiss band
    const loop = (b: AudioBuffer) => {
      const s = ac.createBufferSource();
      s.buffer = b;
      s.loop = true;
      s.start(t, Math.random() * Math.max(0, b.duration - 0.5));
      this.srcs.push(s);
      this.nodes.push(s);
      return s;
    };
    const hiss = ac.createBiquadFilter();
    hiss.type = 'bandpass';
    hiss.frequency.value = 1800;
    hiss.Q.value = 1.1;
    const hissG = ac.createGain();
    hissG.gain.value = 0;
    loop(bank.pink).connect(hiss).connect(hissG).connect(master);
    // the roar (brown thunder) + sizzle (white band)
    const roarLp = ac.createBiquadFilter();
    roarLp.type = 'lowpass';
    roarLp.frequency.value = 1100;
    const roarG = ac.createGain();
    roarG.gain.value = 0;
    loop(bank.brown).connect(roarLp).connect(roarG).connect(master);
    const siz = ac.createBiquadFilter();
    siz.type = 'bandpass';
    siz.frequency.value = 3600;
    siz.Q.value = 0.8;
    const sizzleG = ac.createGain();
    sizzleG.gain.value = 0;
    loop(bank.white).connect(siz).connect(sizzleG).connect(master);
    // sub
    const sub = ac.createOscillator();
    sub.type = 'sine';
    sub.frequency.value = 38;
    const subG = ac.createGain();
    subG.gain.value = 0;
    sub.connect(subG).connect(master);
    for (const o of [sawA, sawB, lfo, sub]) {
      o.start(t);
      this.srcs.push(o);
    }
    this.nodes.push(master, sawA, sawB, sawG, lp, trem, lfo, lfoDepth, hiss, hissG, roarLp, roarG, siz, sizzleG, sub, subG);
    this.params.push(master.gain, sawA.frequency, sawB.frequency, lp.frequency, lfo.frequency, lfoDepth.gain, hissG.gain, hiss.frequency, roarG.gain, sizzleG.gain, subG.gain, sub.frequency, sawG.gain);
    Object.assign(this, { sawA, sawB, sub, lfo, lp, hiss, sawG, hissG, roarG, sizzleG, subG, trem, lfoDepth, master });
    return true;
  }

  /** Per frame. s = null: not the hero / silent. level 0..1. */
  update(realDt: number, s: BeamSoundState | null, level: number): void {
    const on = !!s && (s.charging || s.beamOn);
    if (!this.master) {
      if (!on || level <= 0) return;
      if (!this.build()) return;
    }
    const ac = this.ac;
    if (!on || !s) {
      setSmooth(ac, this.master!.gain, 0, 0.12, 1e-4);
      this.idle += realDt;
      if (this.idle > 2) this.teardown();
      return;
    }
    this.idle = 0;
    if (s.charging) {
      const c = s.charge;
      setSmooth(ac, this.master!.gain, level * (0.35 + 0.45 * c), 0.08, 1e-3);
      setSmooth(ac, this.sawA!.frequency, 55 * (1 + c), 0.1, 0.5);
      setSmooth(ac, this.sawB!.frequency, 82.5 * (1 + c), 0.1, 0.5);
      setSmooth(ac, this.sawG!.gain, 0.12 + 0.1 * c, 0.1, 1e-3);
      setSmooth(ac, this.lp!.frequency, 220 + 2600 * c * c, 0.1, 1);
      setSmooth(ac, this.lfo!.frequency, 6 + 10 * c, 0.15, 0.1);
      setSmooth(ac, this.lfoDepth!.gain, 0.15 + 0.2 * c, 0.15, 1e-3);
      setSmooth(ac, this.hissG!.gain, 0.04 + 0.3 * c, 0.1, 1e-3);
      setSmooth(ac, this.hiss!.frequency, 1500 + 3500 * c, 0.15, 1);
      setSmooth(ac, this.roarG!.gain, 0, 0.1, 1e-4);
      setSmooth(ac, this.sizzleG!.gain, 0.02 * c, 0.1, 1e-4);
      setSmooth(ac, this.subG!.gain, 0.1 + 0.4 * c, 0.15, 1e-3);
      setSmooth(ac, this.sub!.frequency, 34 + 10 * c, 0.2, 0.1);
      return;
    }
    // firing: the roar, fading over the last 0.4 s
    const c = s.beamCharge;
    const left = s.beamDur - s.beamT;
    const f = left < 0.4 ? Math.max(0, left / 0.4) : 1;
    setSmooth(ac, this.master!.gain, level * (0.7 + 0.5 * c) * f, 0.05, 1e-3);
    setSmooth(ac, this.sawA!.frequency, 70 * (1 + 0.6 * c), 0.06, 0.5);
    setSmooth(ac, this.sawB!.frequency, 105 * (1 + 0.6 * c), 0.06, 0.5);
    setSmooth(ac, this.sawG!.gain, 0.16, 0.06, 1e-3);
    setSmooth(ac, this.lp!.frequency, 900 + 900 * c, 0.08, 1);
    setSmooth(ac, this.lfo!.frequency, 9, 0.1, 0.1);
    setSmooth(ac, this.lfoDepth!.gain, 0.12, 0.1, 1e-3);
    setSmooth(ac, this.hissG!.gain, 0.12, 0.08, 1e-3);
    setSmooth(ac, this.hiss!.frequency, 2400, 0.1, 1);
    setSmooth(ac, this.roarG!.gain, 0.8 + 0.5 * c, 0.05, 1e-3);
    setSmooth(ac, this.sizzleG!.gain, 0.18 + 0.12 * c, 0.05, 1e-3);
    setSmooth(ac, this.subG!.gain, 0.55 + 0.35 * c, 0.06, 1e-3);
    setSmooth(ac, this.sub!.frequency, 32, 0.1, 0.1);
  }

  private teardown(): void {
    for (const s of this.srcs) {
      try {
        s.stop();
      } catch {
        /* already stopped */
      }
    }
    for (const n of this.nodes) n.disconnect();
    for (const p of this.params) forgetParam(p);
    this.nodes = [];
    this.srcs = [];
    this.params = [];
    this.sawA = this.sawB = this.sub = this.lfo = null;
    this.lp = this.hiss = null;
    this.sawG = this.hissG = this.roarG = this.sizzleG = this.subG = this.trem = this.lfoDepth = this.master = null;
    this.idle = 0;
  }

  dispose(): void {
    this.teardown();
  }
}
