import type { SfxBank } from './bakes';
import type { Mixer } from './Mixer';
import { forgetParam, setSmooth } from './Voices';

/** What the Sky Orb sound follows (H07 `ctx.features.heroOrb`). */
export interface OrbSoundLike {
  readonly phase: 'idle' | 'gather' | 'fly' | 'blast';
  readonly gatherT: number;
  readonly charge: number;
  readonly radius: number;
  readonly center: { x: number; y: number; z: number };
}

/** Vowel formants of the choir ("ah" → "oh" as it swells). */
const F1 = [730, 570];
const F2 = [1090, 840];

/**
 * H07 · the Sky Orb's held voice (centred while gathering: it is your power; by distance once thrown). Gathering: a sub
 * hum (two sines beating, 27 → 44 Hz) that shakes the room, a choir pad (three detuned saws through two vowel formants,
 * rising a fifth, a tremolo speeding up), and the hiss of the light threads (pink noise through a band climbing to
 * 7 kHz). Thrown: the pad drops away, a deep roar (brown noise, lowpass) + the sub follow the orb by distance. One-shot
 * `flash()`: the sound of the light at the burst (a bright noise bloom + a sub drop; the boom comes with F01's blast).
 * Built on first use, torn down after 2 s of silence.
 */
export class HeroOrbSound {
  private nodes: AudioNode[] = [];
  private srcs: AudioScheduledSourceNode[] = [];
  private params: AudioParam[] = [];
  private subs: OscillatorNode[] = [];
  private subG: GainNode | null = null;
  private saws: OscillatorNode[] = [];
  private padG: GainNode | null = null;
  private f1: BiquadFilterNode | null = null;
  private f2: BiquadFilterNode | null = null;
  private lfo: OscillatorNode | null = null;
  private lfoDepth: GainNode | null = null;
  private hiss: BiquadFilterNode | null = null;
  private hissG: GainNode | null = null;
  private roar: BiquadFilterNode | null = null;
  private roarG: GainNode | null = null;
  private master: GainNode | null = null;
  private idle = 0;

  constructor(private ac: AudioContext, private mixer: Mixer, private bank: SfxBank) {}

  private build(): boolean {
    const { ac, bank } = this;
    if (!bank.pink || !bank.brown) return false;
    const t = ac.currentTime;
    const master = ac.createGain();
    master.gain.value = 0;
    master.connect(this.mixer.buses.sfx.input);
    const loop = (b: AudioBuffer) => {
      const s = ac.createBufferSource();
      s.buffer = b;
      s.loop = true;
      s.start(t, Math.random() * Math.max(0, b.duration - 0.5));
      this.srcs.push(s);
      this.nodes.push(s);
      return s;
    };
    // sub hum: two sines a few tenths of a hertz apart (the slow beat is the "shake")
    const subG = ac.createGain();
    subG.gain.value = 0;
    for (const f of [27, 27.6]) {
      const o = ac.createOscillator();
      o.type = 'sine';
      o.frequency.value = f;
      o.connect(subG);
      this.subs.push(o);
    }
    subG.connect(master);
    // the choir: saws → two formant bandpasses → tremolo
    const padIn = ac.createGain();
    padIn.gain.value = 1;
    const f1 = ac.createBiquadFilter();
    f1.type = 'bandpass';
    f1.frequency.value = F1[0];
    f1.Q.value = 7;
    const f2 = ac.createBiquadFilter();
    f2.type = 'bandpass';
    f2.frequency.value = F2[0];
    f2.Q.value = 9;
    const padG = ac.createGain();
    padG.gain.value = 0;
    const trem = ac.createGain();
    trem.gain.value = 0.8;
    const lfo = ac.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 3;
    const lfoDepth = ac.createGain();
    lfoDepth.gain.value = 0.15;
    lfo.connect(lfoDepth).connect(trem.gain);
    const detune = [-8, 0, 9];
    const ratios = [1, 1.5, 2];
    for (let i = 0; i < 3; i++) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = 110 * ratios[i];
      o.detune.value = detune[i];
      o.connect(padIn);
      this.saws.push(o);
    }
    padIn.connect(f1).connect(padG);
    padIn.connect(f2).connect(padG);
    padG.connect(trem).connect(master);
    // the threads' hiss
    const hiss = ac.createBiquadFilter();
    hiss.type = 'bandpass';
    hiss.frequency.value = 1800;
    hiss.Q.value = 0.9;
    const hissG = ac.createGain();
    hissG.gain.value = 0;
    loop(bank.pink).connect(hiss).connect(hissG).connect(master);
    // the flight roar
    const roar = ac.createBiquadFilter();
    roar.type = 'lowpass';
    roar.frequency.value = 140;
    roar.Q.value = 0.8;
    const roarG = ac.createGain();
    roarG.gain.value = 0;
    loop(bank.brown).connect(roar).connect(roarG).connect(master);
    for (const o of [...this.subs, ...this.saws, lfo]) {
      o.start(t);
      this.srcs.push(o);
    }
    this.nodes.push(master, subG, padIn, f1, f2, padG, trem, lfo, lfoDepth, hiss, hissG, roar, roarG, ...this.subs, ...this.saws);
    this.params.push(master.gain, subG.gain, f1.frequency, f2.frequency, padG.gain, lfo.frequency, lfoDepth.gain, hiss.frequency, hissG.gain, roar.frequency, roarG.gain);
    for (const o of this.subs) this.params.push(o.frequency);
    for (const o of this.saws) this.params.push(o.frequency);
    Object.assign(this, { master, subG, f1, f2, padG, lfo, lfoDepth, hiss, hissG, roar, roarG });
    return true;
  }

  /**
   * Per frame. s = null: not live / silent. listener = the camera position (LOCAL) for the thrown orb's distance.
   * level 0..1.
   */
  update(realDt: number, s: OrbSoundLike | null, listener: { x: number; y: number; z: number }, level: number): void {
    const on = !!s && level > 0 && (s.phase === 'gather' || s.phase === 'fly');
    if (!this.master) {
      if (!on) return;
      if (!this.build()) return;
    }
    const ac = this.ac;
    if (!on || !s) {
      setSmooth(ac, this.master!.gain, 0, 0.25, 1e-4);
      this.idle += realDt;
      if (this.idle > 2) this.teardown();
      return;
    }
    this.idle = 0;
    if (s.phase === 'gather') {
      const k = Math.min(1, Math.max(0, s.gatherT / 4));
      const c = s.charge;
      setSmooth(ac, this.master!.gain, level * (0.35 + 0.65 * k), 0.08, 1e-3);
      for (let i = 0; i < 2; i++) setSmooth(ac, this.subs[i].frequency, (27 + 17 * c) * (i === 0 ? 1 : 1.022), 0.2, 0.05);
      setSmooth(ac, this.subG!.gain, 0.25 + 0.6 * k, 0.1, 1e-3);
      const ratios = [1, 1.5, 2];
      for (let i = 0; i < 3; i++) setSmooth(ac, this.saws[i].frequency, 110 * ratios[i] * (1 + 0.5 * c), 0.25, 0.3);
      setSmooth(ac, this.padG!.gain, 0.05 + 0.22 * k, 0.12, 1e-3);
      setSmooth(ac, this.f1!.frequency, F1[0] + (F1[1] - F1[0]) * c, 0.3, 1);
      setSmooth(ac, this.f2!.frequency, F2[0] + (F2[1] - F2[0]) * c, 0.3, 1);
      setSmooth(ac, this.lfo!.frequency, 3 + 6 * c, 0.2, 0.05);
      setSmooth(ac, this.lfoDepth!.gain, 0.12 + 0.18 * c, 0.2, 1e-3);
      setSmooth(ac, this.hiss!.frequency, 1600 + 5400 * k, 0.2, 1);
      setSmooth(ac, this.hissG!.gain, 0.04 + 0.2 * k, 0.1, 1e-3);
      setSmooth(ac, this.roarG!.gain, 0.05 * k, 0.2, 1e-4);
    } else {
      // thrown: the roar and the sub follow it by distance; the choir falls away
      const dx = s.center.x - listener.x, dy = s.center.y - listener.y, dz = s.center.z - listener.z;
      const d = Math.max(0, Math.sqrt(dx * dx + dy * dy + dz * dz) - s.radius);
      const att = 1 / (1 + d / 260);
      setSmooth(ac, this.master!.gain, level * att, 0.15, 1e-4);
      setSmooth(ac, this.padG!.gain, 0, 0.5, 1e-4);
      setSmooth(ac, this.hissG!.gain, 0.03, 0.4, 1e-4);
      setSmooth(ac, this.subG!.gain, 0.75, 0.2, 1e-3);
      for (let i = 0; i < 2; i++) setSmooth(ac, this.subs[i].frequency, 32 * (i === 0 ? 1 : 1.03), 0.4, 0.05);
      setSmooth(ac, this.roar!.frequency, 90 + 260 * att, 0.3, 1);
      setSmooth(ac, this.roarG!.gain, 0.55, 0.2, 1e-3);
    }
  }

  /**
   * The light of the burst (arrives at once; F01's boom follows by distance): a bright noise bloom swelling and
   * dying over ~2.5 s and a sub drop. k 0..1 (distance-scaled by the caller).
   */
  flash(k: number): void {
    const { ac, bank } = this;
    if (!bank.white || k <= 0.01) return;
    const t = ac.currentTime + 0.01;
    const out = ac.createGain();
    out.gain.value = 1;
    out.connect(this.mixer.buses.sfx.input);
    const src = ac.createBufferSource();
    src.buffer = bank.white;
    src.loop = true;
    const bp = ac.createBiquadFilter();
    bp.type = 'highpass';
    bp.frequency.setValueAtTime(5200, t);
    bp.frequency.exponentialRampToValueAtTime(900, t + 2.4);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.32 * k, t + 0.04);
    g.gain.setTargetAtTime(0, t + 0.15, 0.8);
    src.connect(bp).connect(g).connect(out);
    const sub = ac.createOscillator();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(70, t);
    sub.frequency.exponentialRampToValueAtTime(22, t + 1.8);
    const sg = ac.createGain();
    sg.gain.setValueAtTime(0, t);
    sg.gain.linearRampToValueAtTime(0.7 * k, t + 0.03);
    sg.gain.setTargetAtTime(0, t + 0.2, 0.6);
    sub.connect(sg).connect(out);
    src.start(t, Math.random() * Math.max(0, bank.white.duration - 3));
    sub.start(t);
    const end = t + 3.2;
    src.stop(end);
    sub.stop(end);
    sub.onended = () => {
      for (const n of [src, bp, g, sub, sg, out]) n.disconnect();
    };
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
    this.subs = [];
    this.saws = [];
    this.subG = this.padG = this.lfoDepth = this.hissG = this.roarG = this.master = null;
    this.f1 = this.f2 = this.hiss = this.roar = null;
    this.lfo = null;
    this.idle = 0;
  }

  dispose(): void {
    this.teardown();
  }
}
