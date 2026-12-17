import type { SfxBank } from '../bakes';
import { keep } from '../Voices';
import { MUSIC } from './config';
import { mtof, type PadKind } from './Moods';

export type LayerName = 'pad' | 'lead' | 'bass' | 'perc' | 'ost' | 'drums' | 'brass';
export const LAYERS: readonly LayerName[] = ['pad', 'lead', 'bass', 'perc', 'ost', 'drums', 'brass'];

/** Voice priorities for the oscillator cap: 0 stinger, 1 drums / bass, 2 lead, 3 ostinato / arps / perc. */
const RESERVE = [0, 1, 3, 5];

/**
 * F14 · the music's synth rack. Every note is an oscillator (or a slice of a shared noise buffer) scheduled on the
 * AudioContext clock that stops itself; `alive` counts oscillators (the 24 / 12 cap). Persistent: the pad (3 chord
 * voices × 2 detuned saws, 1 on phones, gliding between chords through ONE lowpass with a slow LFO + vibrato) and the
 * music's own small echo (desktop). Layers → `main` (the drop cuts it) → the music bus; stingers → `hits` (never cut).
 */
export class MusicSynth {
  readonly main: GainNode;
  readonly hits: GainNode;
  readonly layer: Record<LayerName, GainNode>;
  alive = 0;
  peak = 0;
  skipped = 0;
  cap: number;
  private padOsc: OscillatorNode[] = [];
  private padVoice: GainNode[] = [];
  private padF: BiquadFilterNode;
  private padAmp: GainNode;
  private lfoG: GainNode;
  private vibG: GainNode;
  private bassF: BiquadFilterNode;
  private ostF: BiquadFilterNode;
  private hatF: BiquadFilterNode;
  private snareF: BiquadFilterNode;
  private echoIn: GainNode | null = null;
  readonly echoOut: GainNode | null = null;
  private padBase = 1100;
  private padLift = 0;
  padKind: PadKind = 'warm';
  private persistent = 0;
  /** T8-N06-b: the last stand's sustained string note (null = none sounding). */
  private held: { amp: GainNode; f: BiquadFilterNode; oscs: OscillatorNode[] } | null = null;

  constructor(
    private readonly ac: AudioContext,
    private readonly dest: AudioNode,
    private readonly bank: SfxBank,
    readonly phone: boolean,
  ) {
    this.cap = phone ? MUSIC.maxOscPhone : MUSIC.maxOsc;
    this.main = keep(ac.createGain());
    this.main.connect(dest);
    this.hits = keep(ac.createGain());
    this.hits.gain.value = MUSIC.stinger;
    this.hits.connect(dest);
    const L = {} as Record<LayerName, GainNode>;
    for (const n of LAYERS) {
      const g = keep(ac.createGain());
      g.gain.value = 0;
      g.connect(this.main);
      L[n] = g;
    }
    this.layer = L;
    // the pad: chord voices → lowpass (LFO) → amp (gates) → pad layer
    this.padF = keep(ac.createBiquadFilter());
    this.padF.type = 'lowpass';
    this.padF.frequency.value = this.padBase;
    this.padF.Q.value = 0.7;
    this.padAmp = keep(ac.createGain());
    this.padF.connect(this.padAmp).connect(L.pad);
    const lfo = keep(ac.createOscillator());
    lfo.frequency.value = 0.11;
    this.lfoG = keep(ac.createGain());
    this.lfoG.gain.value = 320;
    lfo.connect(this.lfoG).connect(this.padF.frequency);
    lfo.start();
    const vib = keep(ac.createOscillator());
    vib.frequency.value = 5.1;
    this.vibG = keep(ac.createGain());
    this.vibG.gain.value = 0;
    vib.connect(this.vibG);
    vib.start();
    this.persistent = 2;
    const per = phone ? 1 : 2;
    for (let i = 0; i < 3; i++) {
      const vg = keep(ac.createGain());
      vg.gain.value = 0;
      vg.connect(this.padF);
      this.padVoice.push(vg);
      for (let j = 0; j < per; j++) {
        const o = keep(ac.createOscillator());
        o.type = 'sawtooth';
        o.frequency.value = mtof(48 + i * 4);
        o.detune.value = per === 1 ? 0 : j === 0 ? -8 : 8;
        this.vibG.connect(o.detune);
        o.connect(vg);
        o.start();
        this.padOsc.push(o);
        this.persistent++;
      }
    }
    this.alive = this.persistent;
    // shared filters of the mono-ish layers
    this.bassF = keep(ac.createBiquadFilter());
    this.bassF.type = 'lowpass';
    this.bassF.Q.value = 2;
    this.bassF.connect(L.bass);
    this.ostF = keep(ac.createBiquadFilter());
    this.ostF.type = 'bandpass';
    this.ostF.frequency.value = 1700;
    this.ostF.Q.value = 0.6;
    this.ostF.connect(L.ost);
    this.hatF = keep(ac.createBiquadFilter());
    this.hatF.type = 'highpass';
    this.hatF.frequency.value = 7200;
    this.hatF.connect(L.perc);
    this.snareF = keep(ac.createBiquadFilter());
    this.snareF.type = 'bandpass';
    this.snareF.frequency.value = 1800;
    this.snareF.Q.value = 0.7;
    this.snareF.connect(L.drums);
    // the music's own echo room (desktop): main + hits → dotted-8th delay with a damped feedback
    if (!phone) {
      const ein = keep(ac.createGain());
      ein.gain.value = MUSIC.echo;
      const d = keep(ac.createDelay(1));
      d.delayTime.value = 0.36;
      const lp = keep(ac.createBiquadFilter());
      lp.type = 'lowpass';
      lp.frequency.value = 2600;
      const fb = keep(ac.createGain());
      fb.gain.value = 0.34;
      const out = keep(ac.createGain());
      out.gain.value = 0.7;
      ein.connect(d).connect(lp).connect(fb).connect(d);
      lp.connect(out).connect(dest);
      this.main.connect(ein);
      this.hits.connect(ein);
      this.echoIn = ein;
      this.echoOut = out;
    }
  }

  /** Room for `n` more oscillators at priority `prio` (counts a skip when not). */
  room(n: number, prio: number): boolean {
    if (this.alive + n <= this.cap - RESERVE[prio]) return true;
    this.skipped++;
    return false;
  }

  // ─────────────────────────────── primitives ───────────────────────────────
  private env(t: number, peak: number, a: number, d: number, dest: AudioNode): GainNode {
    const g = this.ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(Math.max(0.0002, peak), t + a);
    g.gain.exponentialRampToValueAtTime(0.0001, t + a + d);
    g.connect(dest);
    return g;
  }

  /** A held envelope: attack, hold at peak until `end`, release `rel`. */
  private hold(t: number, peak: number, a: number, end: number, rel: number, dest: AudioNode): GainNode {
    const g = this.ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(Math.max(0.0002, peak), t + a);
    g.gain.setValueAtTime(Math.max(0.0002, peak), Math.max(t + a, end));
    g.gain.exponentialRampToValueAtTime(0.0001, Math.max(t + a, end) + rel);
    g.connect(dest);
    return g;
  }

  private osc(type: OscillatorType, f: number, t: number, end: number, dest: AudioNode, also: AudioNode | null = null, detune = 0): OscillatorNode {
    const o = this.ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f, t);
    if (detune) o.detune.setValueAtTime(detune, t);
    o.connect(dest);
    o.start(t);
    o.stop(end);
    this.alive++;
    if (this.alive > this.peak) this.peak = this.alive;
    o.onended = () => {
      o.disconnect();
      also?.disconnect();
      this.alive--;
    };
    return o;
  }

  private noise(buf: AudioBuffer | null, t: number, dur: number, dest: AudioNode, also: AudioNode | null = null): void {
    if (!buf) return;
    const s = this.ac.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.connect(dest);
    s.start(t, Math.random() * Math.max(0.01, buf.duration - 0.5));
    s.stop(t + dur);
    s.onended = () => {
      s.disconnect();
      also?.disconnect();
    };
  }

  // ─────────────────────────────── the pad ───────────────────────────────
  /** Glide the pad's 3 voices to a new chord at `t` (MIDI notes). */
  chord(t: number, notes: readonly number[], glide = 0.06): void {
    let k = 0;
    const per = this.padOsc.length / 3;
    for (let i = 0; i < 3; i++) {
      const f = mtof(notes[i % notes.length]);
      for (let j = 0; j < per; j++) this.padOsc[k++].frequency.setTargetAtTime(f, t, glide);
    }
  }

  /** Timbre of the pad (mood change, at a bar line). */
  setPad(kind: PadKind, t: number): void {
    this.padKind = kind;
    const type: OscillatorType = kind === 'glass' ? 'triangle' : 'sawtooth';
    for (const o of this.padOsc) if (o.type !== type) o.type = type;
    this.padBase = kind === 'glass' ? 2600 : kind === 'choir' ? 900 : kind === 'gated' ? 2200 : 1100;
    this.padF.Q.setTargetAtTime(kind === 'choir' ? 6 : kind === 'glass' ? 1.5 : 0.7, t, 0.2);
    this.vibG.gain.setTargetAtTime(kind === 'choir' ? 9 : kind === 'glass' ? 14 : 3, t, 0.3);
    this.lfoG.gain.setTargetAtTime(kind === 'choir' ? 180 : 320, t, 0.3);
    const vg = (kind === 'glass' ? 0.5 : 0.36) / (this.padOsc.length / 3);
    for (const g of this.padVoice) g.gain.setTargetAtTime(vg, t, 0.3);
    this.padAmp.gain.cancelScheduledValues(t);
    this.padAmp.gain.setTargetAtTime(1, t, 0.05);
    this.applyPadF(t);
  }

  /** 0..1: opens the pad (a climbing plane: strings rise with altitude). */
  lift(k: number, t: number): void {
    if (Math.abs(k - this.padLift) < 0.03) return;
    this.padLift = k;
    this.applyPadF(t);
  }

  private applyPadF(t: number): void {
    this.padF.frequency.setTargetAtTime(this.padBase * (1 + 2.2 * this.padLift), t, 0.6);
  }

  /** Gated pad: one 8th-note pump at `t`. */
  gate(t: number, len: number): void {
    const g = this.padAmp.gain;
    g.setValueAtTime(1, t);
    g.setTargetAtTime(0.18, t + len * 0.45, len * 0.12);
  }

  /** Silence the pad voices (music off) / bring them back. */
  padOn(on: boolean, t: number): void {
    const vg = on ? (this.padKind === 'glass' ? 0.5 : 0.36) / (this.padOsc.length / 3) : 0;
    for (const g of this.padVoice) g.gain.setTargetAtTime(vg, t, 0.2);
  }

  // ─────────────────────────────── melodic voices ───────────────────────────────
  /** FM bell (2-op). kind 'glass' = inharmonic + detuned (the violet forest), 'toy' = toy piano (hard, short). */
  bell(t: number, m: number, v: number, kind: 'bell' | 'glass' | 'toy' = 'bell'): void {
    if (!this.room(2, 2)) return;
    const ac = this.ac;
    const f = mtof(m);
    const dec = kind === 'toy' ? 0.45 : kind === 'glass' ? 1.4 : 0.95;
    const out = this.env(t, v * (kind === 'toy' ? 0.5 : 0.42), 0.003, dec, this.layer.lead);
    const mg = ac.createGain();
    const ratio = kind === 'glass' ? 2.76 : kind === 'toy' ? 4 : 3.5;
    mg.gain.setValueAtTime(f * (kind === 'toy' ? 3 : 1.8) * v, t);
    mg.gain.exponentialRampToValueAtTime(f * 0.05, t + dec * 0.5);
    const car = this.osc('sine', f, t, t + dec + 0.05, out, out, kind === 'glass' ? (Math.random() - 0.5) * 30 : 0);
    const mod = this.osc('sine', f * ratio, t, t + dec + 0.05, mg, mg);
    void mod;
    mg.connect(car.frequency);
  }

  /** Guitar-ish pluck: a saw through its own quick lowpass sweep. */
  pluck(t: number, m: number, v: number): void {
    if (!this.room(1, 2)) return;
    const ac = this.ac;
    const out = this.env(t, v * 0.32, 0.002, 0.7, this.layer.lead);
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.Q.value = 1.5;
    f.frequency.setValueAtTime(3800, t);
    f.frequency.exponentialRampToValueAtTime(380, t + 0.35);
    f.connect(out);
    this.osc('sawtooth', mtof(m), t, t + 0.75, f, out);
  }

  /** Horn / brass lead: saw with an envelope-driven lowpass (the "blat"). */
  horn(t: number, m: number, v: number, dur: number, dest: AudioNode = this.layer.lead): void {
    if (!this.room(1, 2)) return;
    const ac = this.ac;
    const end = t + Math.max(0.12, dur);
    const out = this.hold(t, v * 0.3, 0.06, end, 0.18, dest);
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.Q.value = 1.2;
    f.frequency.setValueAtTime(350, t);
    f.frequency.linearRampToValueAtTime(2200 * (0.7 + 0.5 * v), t + 0.08);
    f.frequency.setTargetAtTime(1000, t + 0.1, 0.25);
    f.connect(out);
    this.osc('sawtooth', mtof(m), t, end + 0.22, f, out);
  }

  /** Synthwave arp note (square, short). */
  arp(t: number, m: number, v: number, len: number): void {
    if (!this.room(1, 3)) return;
    const out = this.env(t, v * 0.12, 0.003, Math.max(0.06, len), this.layer.lead);
    this.osc('square', mtof(m), t, t + len + 0.08, out, out);
  }

  /** Kazoo-like buzzy lead (the absurd ring at level ≥ 1): saw + vibrato through a nasal band. */
  kazoo(t: number, m: number, v: number, dur: number): void {
    if (!this.room(1, 2)) return;
    const ac = this.ac;
    const end = t + Math.max(0.1, dur);
    const out = this.hold(t, v * 0.13, 0.03, end, 0.08, this.layer.lead);
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 1300;
    f.Q.value = 2.5;
    f.connect(out);
    const o = this.osc('sawtooth', mtof(m), t, end + 0.1, f, out);
    o.frequency.setTargetAtTime(mtof(m) * 1.012, t + 0.12, 0.08);
  }

  /** Bass (mono: the shared lowpass gets the envelope). square for neon. */
  bass(t: number, m: number, v: number, dur: number, square = false): void {
    if (!this.room(1, 1)) return;
    const F = this.bassF.frequency;
    F.cancelScheduledValues(t);
    F.setValueAtTime(square ? 1600 : 1100, t);
    F.exponentialRampToValueAtTime(square ? 300 : 220, t + Math.min(0.25, dur));
    const out = this.hold(t, v * 0.5, 0.006, t + dur * 0.8, 0.08, this.bassF);
    this.osc(square ? 'square' : 'sawtooth', mtof(m), t, t + dur + 0.1, out, out);
  }

  /** Ostinato string (short saw through the shared band). */
  ost(t: number, m: number, v: number, len: number): void {
    if (!this.room(1, 3)) return;
    const out = this.env(t, v * 0.28, 0.008, len, this.ostF);
    this.osc('sawtooth', mtof(m), t, t + len + 0.06, out, out, (Math.random() - 0.5) * 8);
  }

  /** Low pulse (sine thump on the beat, tension). */
  pulse(t: number, m: number, v: number): void {
    if (!this.room(1, 3)) return;
    const out = this.env(t, v * 0.45, 0.01, 0.3, this.layer.ost);
    this.osc('sine', mtof(m), t, t + 0.36, out, out);
  }

  /** Noise riser ending at `t + dur` (a build). */
  riser(t: number, dur: number, v: number): void {
    const ac = this.ac;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, v * 0.22), t + dur);
    g.gain.linearRampToValueAtTime(0, t + dur + 0.03);
    g.connect(this.layer.ost);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.3;
    bp.frequency.setValueAtTime(350, t);
    bp.frequency.exponentialRampToValueAtTime(7000, t + dur);
    bp.connect(g);
    this.noise(this.bank.white, t, dur + 0.05, bp, g);
  }

  /** Brass stab: a chord of saws through one sweeping lowpass. */
  stab(t: number, notes: readonly number[], v: number, dur: number, dest: AudioNode = this.layer.brass, prio = 2): void {
    const n = Math.min(notes.length, this.phone ? 2 : 3);
    if (!this.room(n, prio)) return;
    const ac = this.ac;
    const out = this.hold(t, v * 0.26, 0.015, t + dur, 0.2, dest);
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.Q.value = 1.4;
    f.frequency.setValueAtTime(500, t);
    f.frequency.linearRampToValueAtTime(3200, t + 0.05);
    f.frequency.setTargetAtTime(900, t + 0.08, 0.2);
    f.connect(out);
    for (let i = 0; i < n; i++) this.osc('sawtooth', mtof(notes[i]), t, t + dur + 0.25, f, i === 0 ? out : null, (i - 1) * 6);
    // the filter goes with the first oscillator's cleanup (out), the others only disconnect themselves
    void f;
  }

  // ─────────────────────────────── drums ───────────────────────────────
  kick(t: number, v: number, deep = false, dest: AudioNode = this.layer.drums): void {
    if (!this.room(1, 1)) return;
    const out = this.env(t, v * 0.9, 0.002, deep ? 0.5 : 0.3, dest);
    const o = this.osc('sine', deep ? 120 : 155, t, t + (deep ? 0.6 : 0.4), out, out);
    o.frequency.exponentialRampToValueAtTime(deep ? 34 : 44, t + (deep ? 0.18 : 0.12));
  }

  snare(t: number, v: number, clap = false): void {
    const out = this.env(t, v * (clap ? 0.5 : 0.42), 0.002, clap ? 0.14 : 0.17, this.snareF);
    this.noise(this.bank.white, t, 0.22, out, out);
    if (!clap && this.room(1, 1)) {
      const b = this.env(t, v * 0.3, 0.002, 0.09, this.layer.drums);
      const o = this.osc('triangle', 200, t, t + 0.14, b, b);
      o.frequency.exponentialRampToValueAtTime(150, t + 0.08);
    }
  }

  hat(t: number, v: number, open = false, dest: AudioNode | null = null): void {
    if (dest) {
      // drums-layer hats (level 3) share the perc filter, routed through their own gain into the drums layer
      const out = this.env(t, v * 0.16, 0.001, open ? 0.22 : 0.045, dest);
      const hp = this.ac.createBiquadFilter();
      hp.type = 'highpass';
      hp.frequency.value = 7500;
      hp.connect(out);
      this.noise(this.bank.white, t, open ? 0.3 : 0.07, hp, out);
      return;
    }
    const out = this.env(t, v * 0.16, 0.001, open ? 0.22 : 0.045, this.hatF);
    this.noise(this.bank.white, t, open ? 0.3 : 0.07, out, out);
  }

  /** Shaker / woodblock tick for the soft percussion layer. */
  tick(t: number, v: number, wood = false): void {
    if (!wood) return this.hat(t, v * 0.6);
    if (!this.room(1, 3)) return;
    const out = this.env(t, v * 0.18, 0.001, 0.05, this.layer.perc);
    this.osc('sine', 1250, t, t + 0.08, out, out);
  }

  tom(t: number, m: number, v: number, dest: AudioNode = this.layer.drums): void {
    if (!this.room(1, 1)) return;
    const out = this.env(t, v * 0.6, 0.003, 0.35, dest);
    const f = mtof(m);
    const o = this.osc('sine', f * 1.5, t, t + 0.42, out, out);
    o.frequency.exponentialRampToValueAtTime(f, t + 0.06);
  }

  /** Deep taiko (building collapses on the beat): a low drum head + a slap of brown noise. */
  taiko(t: number, v: number): void {
    if (this.room(1, 1)) {
      const out = this.env(t, v * 0.95, 0.003, 0.65, this.hits);
      const o = this.osc('sine', 95, t, t + 0.75, out, out);
      o.frequency.exponentialRampToValueAtTime(48, t + 0.2);
    }
    const n = this.env(t, v * 0.35, 0.002, 0.12, this.hits);
    const lp = this.ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 900;
    lp.connect(n);
    this.noise(this.bank.brown ?? this.bank.pink, t, 0.16, lp, n);
  }

  // ─────────────────────────────── stinger parts (hits bus) ───────────────────────────────
  timpani(t: number, m: number, v: number): void {
    if (this.room(1, 0)) {
      const out = this.env(t, v * 0.8, 0.004, 1.1, this.hits);
      const f = mtof(m);
      const o = this.osc('sine', f * 1.08, t, t + 1.2, out, out);
      o.frequency.exponentialRampToValueAtTime(f, t + 0.08);
    }
    const n = this.env(t, v * 0.22, 0.002, 0.18, this.hits);
    const lp = this.ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1400;
    lp.connect(n);
    this.noise(this.bank.pink, t, 0.22, lp, n);
  }

  /** A timpani roll (noise-only strokes after the first: no oscillators) from t over `dur`. */
  roll(t: number, dur: number, v: number, crescendo: boolean): void {
    const ac = this.ac;
    const g = ac.createGain();
    if (crescendo) {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, v * 0.5), t + dur);
      g.gain.linearRampToValueAtTime(0, t + dur + 0.02);
    } else {
      g.gain.setValueAtTime(v * 0.5, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    }
    g.connect(this.hits);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 260;
    lp.Q.value = 4;
    lp.connect(g);
    // the stroke flutter: AM at ~14 Hz from a tiny LFO is an oscillator; a gain sequence costs none
    const stroke = ac.createGain();
    stroke.connect(lp);
    for (let k = 0, s = t; s < t + dur; k++, s += 0.07) {
      stroke.gain.setValueAtTime(1, s);
      stroke.gain.setTargetAtTime(0.35, s + 0.01, 0.025);
    }
    this.noise(this.bank.brown ?? this.bank.pink, t, dur + 0.05, stroke, g);
  }

  subDrop(t: number, v: number, dur = 1.6): void {
    if (!this.room(1, 0)) return;
    const out = this.env(t, v * 0.9, 0.01, dur, this.hits);
    const o = this.osc('sine', 92, t, t + dur + 0.1, out, out);
    o.frequency.exponentialRampToValueAtTime(24, t + dur);
  }

  /** Cymbal wash (forward) or a reverse swell ending at t + dur. */
  cymbal(t: number, v: number, dur: number, reverse = false, dest: AudioNode = this.hits): void {
    const ac = this.ac;
    const g = ac.createGain();
    if (reverse) {
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(Math.max(0.0002, v * 0.3), t + dur);
      g.gain.linearRampToValueAtTime(0, t + dur + 0.02);
    } else {
      g.gain.setValueAtTime(v * 0.3, t);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    }
    g.connect(dest);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = reverse ? 3500 : 4800;
    hp.connect(g);
    this.noise(this.bank.white, t, dur + 0.05, hp, g);
  }

  /** Choir hit ("ah" → "oh"): saws through a sweeping formant band. */
  choir(t: number, notes: readonly number[], v: number, dur: number): void {
    const n = Math.min(notes.length, this.phone ? 2 : 3);
    if (!this.room(n, 0)) return;
    const ac = this.ac;
    const out = this.hold(t, v * 0.32, 0.04, t + dur * 0.4, dur * 0.6, this.hits);
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 3;
    f.frequency.setValueAtTime(850, t);
    f.frequency.linearRampToValueAtTime(520, t + dur);
    f.connect(out);
    for (let i = 0; i < n; i++) this.osc('sawtooth', mtof(notes[i]), t, t + dur + 0.1, f, i === 0 ? out : null, (i - 1) * 9);
  }

  /** Echo send open (1) / shut (0) at t (the drop's silence must be silent). */
  /**
   * T8-N06-b · the last stand: ONE sustained string note (two detuned saws + a sine an octave down, slow vibrato,
   * a lowpass that opens and a swell that keeps growing while everyone waits). Straight into the music bus (+ the
   * echo), NOT through `main`: the layers fade out under it. on = false releases it over `rel` s.
   */
  holdString(on: boolean, t: number, midi = 57, rel = 1.4): void {
    const ac = this.ac;
    if (!on) {
      const h = this.held;
      if (!h) return;
      this.held = null;
      const g = h.amp.gain;
      if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(t);
      else {
        g.cancelScheduledValues(t);
        g.setValueAtTime(g.value, t);
      }
      g.setTargetAtTime(0, t, Math.max(0.02, rel / 4));
      for (const o of h.oscs) o.stop(t + rel * 1.6 + 0.05);
      return;
    }
    if (this.held) return;
    const amp = ac.createGain();
    amp.gain.setValueAtTime(0, t);
    amp.gain.linearRampToValueAtTime(0.13, t + 2.2);
    amp.gain.linearRampToValueAtTime(0.2, t + 10);
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.Q.value = 0.9;
    f.frequency.setValueAtTime(650, t);
    f.frequency.linearRampToValueAtTime(2300, t + 10);
    f.connect(amp);
    amp.connect(this.dest);
    if (this.echoIn) amp.connect(this.echoIn);
    const vib = ac.createOscillator();
    vib.frequency.value = 4.6;
    const vg = ac.createGain();
    vg.gain.setValueAtTime(0, t);
    vg.gain.linearRampToValueAtTime(7, t + 3); // the vibrato blooms after the bow settles
    vib.connect(vg);
    const oscs: OscillatorNode[] = [vib];
    const freq = mtof(midi);
    const voice = (type: OscillatorType, hz: number, det: number, lvl: number): void => {
      const o = ac.createOscillator();
      o.type = type;
      o.frequency.value = hz;
      o.detune.value = det;
      vg.connect(o.detune);
      const g = ac.createGain();
      g.gain.value = lvl;
      o.connect(g).connect(f);
      oscs.push(o);
    };
    voice('sawtooth', freq, -6, 0.5);
    if (!this.phone) voice('sawtooth', freq, 6, 0.5);
    voice('sine', freq / 2, 0, 0.6);
    let left = oscs.length;
    for (const o of oscs) {
      o.start(t);
      this.alive++;
      o.onended = () => {
        o.disconnect();
        this.alive--;
        if (--left === 0) {
          vg.disconnect();
          f.disconnect();
          amp.disconnect();
        }
      };
    }
    if (this.alive > this.peak) this.peak = this.alive;
    this.held = { amp, f, oscs };
  }

  get holding(): boolean {
    return this.held !== null;
  }

  echo(open: boolean, t: number): void {
    if (!this.echoOut) return;
    this.echoOut.gain.cancelScheduledValues(t);
    this.echoOut.gain.setTargetAtTime(open ? 0.7 : 0, t, open ? 0.05 : 0.015);
  }

  get persistentOsc(): number {
    return this.persistent;
  }

  dispose(): void {
    this.holdString(false, this.ac.currentTime, 57, 0.05);
    for (const o of this.padOsc) {
      try {
        o.stop();
      } catch {
        /* already stopped */
      }
      o.disconnect();
    }
    this.padOsc.length = 0;
    this.main.disconnect();
    this.hits.disconnect();
    this.echoIn?.disconnect();
    this.echoOut?.disconnect();
  }
}
