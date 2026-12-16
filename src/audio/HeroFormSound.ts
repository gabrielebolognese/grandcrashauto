import type { SfxBank } from './bakes';
import type { Mixer } from './Mixer';
import { forgetParam, setSmooth } from './Voices';

/** What the forms sound follows (H04 `ctx.features.heroForms.sound`). */
export interface FormSoundLike {
  /** 0 idle · 1 transforming · 2 powering down. */
  phase: number;
  /** 0..1 progress. */
  k: number;
  /** Form index (1 gold · 2 blue · 3 violet). */
  form: number;
  violet: boolean;
  /** Holding a form (the hum). */
  aura: number;
}

/** Root pitch per form (Hz): gold G2, blue A2, violet E2 (darker, wider). */
const F0 = [110, 98, 110, 82.4];
/** The stack: root, fifth, octave. */
const RATIOS = [1, 1.5, 2];

/**
 * H04 · Ascend forms held voice (centred: it is your power). Transforming: a stack of three detuned saws (root, fifth,
 * octave) climbing an octave through a resonant lowpass that opens with the build, a tremolo speeding up, a pink-noise
 * swell rising in pitch and a sub growing under it; it is cut dead at the burst (the one-shot takes over). Power-down:
 * the stack sinks and fades. Holding a form: a soft two-sine hum at the form's pitch. Violet: a crackle loop (white
 * noise through a highpass, gated by random spikes every frame). Built on first use, torn down after 2 s of silence.
 */
export class HeroFormSound {
  private nodes: AudioNode[] = [];
  private srcs: AudioScheduledSourceNode[] = [];
  private params: AudioParam[] = [];
  private saws: OscillatorNode[] = [];
  private sawG: GainNode | null = null;
  private lp: BiquadFilterNode | null = null;
  private lfo: OscillatorNode | null = null;
  private lfoDepth: GainNode | null = null;
  private swell: BiquadFilterNode | null = null;
  private swellG: GainNode | null = null;
  private sub: OscillatorNode | null = null;
  private subG: GainNode | null = null;
  private hums: OscillatorNode[] = [];
  private humG: GainNode | null = null;
  private crackG: GainNode | null = null;
  private master: GainNode | null = null;
  private idle = 0;
  private wasPhase = 0;

  constructor(private ac: AudioContext, private mixer: Mixer, private bank: SfxBank) {}

  private build(): boolean {
    const { ac, bank } = this;
    if (!bank.pink || !bank.white) return false;
    const t = ac.currentTime;
    const master = ac.createGain();
    master.gain.value = 0;
    master.connect(this.mixer.buses.sfx.input);
    // the saw stack → resonant lowpass → tremolo → master
    const sawG = ac.createGain();
    sawG.gain.value = 0;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 200;
    lp.Q.value = 6;
    const trem = ac.createGain();
    trem.gain.value = 0.75;
    const lfo = ac.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 4;
    const lfoDepth = ac.createGain();
    lfoDepth.gain.value = 0.22;
    lfo.connect(lfoDepth).connect(trem.gain);
    const detune = [0, 7, -9];
    for (let i = 0; i < 3; i++) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = 55 * RATIOS[i];
      o.detune.value = detune[i];
      o.connect(sawG);
      this.saws.push(o);
    }
    sawG.connect(lp).connect(trem).connect(master);
    const loop = (b: AudioBuffer) => {
      const s = ac.createBufferSource();
      s.buffer = b;
      s.loop = true;
      s.start(t, Math.random() * Math.max(0, b.duration - 0.5));
      this.srcs.push(s);
      this.nodes.push(s);
      return s;
    };
    // the swell (pink band climbing)
    const swell = ac.createBiquadFilter();
    swell.type = 'bandpass';
    swell.frequency.value = 400;
    swell.Q.value = 1.4;
    const swellG = ac.createGain();
    swellG.gain.value = 0;
    loop(bank.pink).connect(swell).connect(swellG).connect(master);
    // sub
    const sub = ac.createOscillator();
    sub.type = 'sine';
    sub.frequency.value = 36;
    const subG = ac.createGain();
    subG.gain.value = 0;
    sub.connect(subG).connect(master);
    // the hum of a held form
    const humG = ac.createGain();
    humG.gain.value = 0;
    for (const r of [2, 3]) {
      const o = ac.createOscillator();
      o.type = 'sine';
      o.frequency.value = 110 * r;
      o.connect(humG);
      this.hums.push(o);
    }
    humG.connect(master);
    // Violet crackle
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2600;
    hp.Q.value = 0.7;
    const crackG = ac.createGain();
    crackG.gain.value = 0;
    loop(bank.white).connect(hp).connect(crackG).connect(master);
    for (const o of [...this.saws, lfo, sub, ...this.hums]) {
      o.start(t);
      this.srcs.push(o);
    }
    this.nodes.push(master, sawG, lp, trem, lfo, lfoDepth, swell, swellG, sub, subG, humG, hp, crackG, ...this.saws, ...this.hums);
    this.params.push(master.gain, sawG.gain, lp.frequency, lfo.frequency, lfoDepth.gain, swell.frequency, swellG.gain, sub.frequency, subG.gain, humG.gain, crackG.gain);
    for (const o of this.saws) this.params.push(o.frequency);
    for (const o of this.hums) this.params.push(o.frequency);
    Object.assign(this, { sawG, lp, lfo, lfoDepth, swell, swellG, sub, subG, humG, crackG, master });
    return true;
  }

  /** Per frame. s = null: not the hero / silent. level 0..1. */
  update(realDt: number, s: FormSoundLike | null, level: number): void {
    const on = !!s && level > 0 && (s.phase !== 0 || s.violet || s.aura > 0);
    if (!this.master) {
      if (!on) return;
      if (!this.build()) return;
    }
    const ac = this.ac;
    if (!on || !s) {
      setSmooth(ac, this.master!.gain, 0, 0.12, 1e-4);
      this.wasPhase = 0;
      this.idle += realDt;
      if (this.idle > 2) this.teardown();
      return;
    }
    this.idle = 0;
    const f0 = F0[s.form] ?? 110;
    const k = Math.min(1, Math.max(0, s.k));
    if (s.phase === 1) {
      setSmooth(ac, this.master!.gain, level * (0.3 + 0.7 * k * k), 0.05, 1e-3);
      for (let i = 0; i < 3; i++) setSmooth(ac, this.saws[i].frequency, f0 * RATIOS[i] * (0.5 + 0.5 * k), 0.06, 0.5);
      setSmooth(ac, this.sawG!.gain, 0.08 + 0.12 * k, 0.06, 1e-3);
      setSmooth(ac, this.lp!.frequency, 220 + 3800 * k * k, 0.06, 1);
      setSmooth(ac, this.lfo!.frequency, 4 + 14 * k, 0.1, 0.1);
      setSmooth(ac, this.lfoDepth!.gain, 0.15 + 0.2 * k, 0.1, 1e-3);
      setSmooth(ac, this.swell!.frequency, 400 + 2800 * k, 0.08, 1);
      setSmooth(ac, this.swellG!.gain, 0.05 + 0.45 * k * k, 0.06, 1e-3);
      setSmooth(ac, this.sub!.frequency, 34 + 22 * k, 0.1, 0.1);
      setSmooth(ac, this.subG!.gain, 0.15 + 0.5 * k, 0.08, 1e-3);
      setSmooth(ac, this.humG!.gain, 0, 0.1, 1e-4);
    } else if (s.phase === 2) {
      const d = 1 - k;
      setSmooth(ac, this.master!.gain, level * 0.35 * d, 0.06, 1e-4);
      for (let i = 0; i < 3; i++) setSmooth(ac, this.saws[i].frequency, f0 * RATIOS[i] * (1 - 0.5 * k), 0.06, 0.5);
      setSmooth(ac, this.sawG!.gain, 0.1 * d, 0.06, 1e-4);
      setSmooth(ac, this.lp!.frequency, 300 + 1500 * d, 0.06, 1);
      setSmooth(ac, this.swellG!.gain, 0.1 * d, 0.06, 1e-4);
      setSmooth(ac, this.subG!.gain, 0.1 * d, 0.06, 1e-4);
      setSmooth(ac, this.humG!.gain, 0, 0.1, 1e-4);
    } else {
      // holding a form: the stack is cut (at the burst: dead in 15 ms), the hum stays
      const cut = this.wasPhase === 1 ? 0.015 : 0.12;
      setSmooth(ac, this.master!.gain, level * 0.5, 0.1, 1e-3);
      setSmooth(ac, this.sawG!.gain, 0, cut, 1e-4);
      setSmooth(ac, this.swellG!.gain, 0, cut, 1e-4);
      setSmooth(ac, this.subG!.gain, 0, cut, 1e-4);
      for (let i = 0; i < 2; i++) setSmooth(ac, this.hums[i].frequency, f0 * (i === 0 ? 2 : 3), 0.2, 0.5);
      setSmooth(ac, this.humG!.gain, s.aura > 0 ? 0.035 : 0, 0.3, 1e-4);
    }
    this.wasPhase = s.phase;
    // Violet: the crackle (random spikes every frame), louder while it builds
    if (s.violet) {
      const r = Math.random();
      const spike = r * r * r * r * r * r;
      setSmooth(ac, this.crackG!.gain, (0.02 + 0.5 * spike) * (s.phase === 1 ? 0.6 + 1.2 * k : 0.6), 0.008, 1e-4);
    } else setSmooth(ac, this.crackG!.gain, 0, 0.05, 1e-4);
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
    this.saws = [];
    this.hums = [];
    this.sawG = this.lfoDepth = this.swellG = this.subG = this.humG = this.crackG = this.master = null;
    this.lp = this.swell = null;
    this.lfo = this.sub = null;
    this.idle = 0;
  }

  dispose(): void {
    this.teardown();
  }
}
