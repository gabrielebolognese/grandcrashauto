import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N15 · Junkworks WebAudio (sfx bus, silent until audio runs): bolt clunk (studio place / remove), metal tear (a part
 * lets go), the exploded-view charge pops, the air horn, and three continuous voices driven every frame: jet whine,
 * rocket roar, saw scream (each one gain node, 0 when idle). N15-b: the propeller buzz (a two-stroke motor rasp chopped
 * by the blade pass: an LFO on its gain, both rising with the throttle; more props = a thicker, detuned swarm) and the
 * balloon bang.
 */
interface Voice {
  g: GainNode;
  f: BiquadFilterNode;
  o: OscillatorNode | null;
}

export class JunkSound {
  private jet: Voice | null = null;
  private rocket: Voice | null = null;
  private saw: Voice | null = null;
  private horn: { g: GainNode; o: OscillatorNode[] } | null = null;
  private prop: { g: GainNode; f: BiquadFilterNode; o: OscillatorNode[]; og: GainNode[]; lfo: OscillatorNode } | null = null;
  private popT = 0;

  constructor(private ctx: GameContext) {}

  private burst(type: BiquadFilterType, f0: number, f1: number, len: number, gain: number, q = 1, delay = 0): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + delay;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + len);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    src.connect(f).connect(g).connect(dest);
    src.start(t, Math.random() * 1.5);
    src.stop(t + len + 0.05);
  }

  private tone(type: OscillatorType, f0: number, f1: number, len: number, gain: number, delay = 0): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + delay;
    const osc = ac.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + len);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + len);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + len + 0.05);
  }

  /** Studio: a part bolted on (heavier = lower). */
  clunk(massKg: number): void {
    const k = Math.min(1, massKg / 1500);
    this.tone('square', 220 - k * 120, 70 - k * 30, 0.12, 0.12);
    this.burst('bandpass', 2600, 900, 0.09, 0.18, 3);
    this.tone('sine', 1400, 1350, 0.25, 0.03, 0.05); // the ratchet ring
  }

  /** Studio: a part unbolted. */
  unclunk(): void {
    this.tone('triangle', 520, 260, 0.1, 0.1);
    this.burst('highpass', 3000, 1500, 0.07, 0.12);
  }

  /** A part tears off its bolts in the world. */
  tear(k = 1): void {
    this.burst('bandpass', 1800, 300, 0.35, 0.3 * k, 2);
    this.tone('sawtooth', 300, 90, 0.25, 0.08 * k);
    this.burst('highpass', 5200, 2600, 0.12, 0.12 * k, 1, 0.03);
  }

  /** Exploded view: the row of bolt charges popping (n pops over ~0.25 s). */
  charges(n: number): void {
    for (let i = 0; i < Math.min(12, n); i++) this.burst('bandpass', 900 + Math.random() * 1200, 200, 0.18, 0.22, 1.5, i * 0.022);
    this.tone('sine', 90, 35, 0.9, 0.3);
  }

  /** A balloon pops: a sharp crack, the rubber snap, a low whump (rate-limited: a cluster pops as a ripple). */
  pop(): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const now = o.ac.currentTime;
    const delay = Math.max(0, this.popT - now);
    if (delay > 0.4) return;
    this.popT = now + delay + 0.045;
    this.burst('highpass', 4200, 1800, 0.07, 0.5, 0.7, delay);
    this.burst('bandpass', 1500, 400, 0.12, 0.3, 1.2, delay + 0.004);
    this.tone('sine', 140, 45, 0.22, 0.22, delay);
  }

  /** Air horn (pitch Hz), held while `on`. */
  setHorn(on: boolean, pitch = 330): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    if (on && !this.horn) {
      const g = ac.createGain();
      g.gain.value = 0.0001;
      g.gain.exponentialRampToValueAtTime(0.16, ac.currentTime + 0.05);
      const os = [1, 1.26, 1.5].map((m) => {
        const x = ac.createOscillator();
        x.type = 'sawtooth';
        x.frequency.value = pitch * m;
        x.connect(g);
        x.start();
        return x;
      });
      g.connect(dest);
      this.horn = { g, o: os };
    } else if (!on && this.horn) {
      const h = this.horn;
      this.horn = null;
      const t = ac.currentTime;
      h.g.gain.cancelScheduledValues(t);
      h.g.gain.setValueAtTime(Math.max(0.0001, h.g.gain.value), t);
      h.g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
      for (const x of h.o) x.stop(t + 0.15);
    }
  }

  private voice(kind: 'jet' | 'rocket' | 'saw'): Voice | null {
    const o = audioOut(this.ctx);
    if (!o) return null;
    const { ac, dest } = o;
    const g = ac.createGain();
    g.gain.value = 0;
    const f = ac.createBiquadFilter();
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    src.loop = true;
    let osc: OscillatorNode | null = null;
    if (kind === 'jet') {
      f.type = 'bandpass';
      f.frequency.value = 1800;
      f.Q.value = 0.8;
      osc = ac.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = 3200;
      const og = ac.createGain();
      og.gain.value = 0.15;
      osc.connect(og).connect(g);
    } else if (kind === 'rocket') {
      f.type = 'lowpass';
      f.frequency.value = 900;
      f.Q.value = 0.6;
    } else {
      f.type = 'bandpass';
      f.frequency.value = 3400;
      f.Q.value = 4;
      osc = ac.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = 1100;
      const og = ac.createGain();
      og.gain.value = 0.2;
      osc.connect(og).connect(g);
    }
    src.connect(f).connect(g).connect(dest);
    src.start();
    osc?.start();
    return { g, f, o: osc };
  }

  /** The propeller motor: a detuned saw / square pair (+ one per extra prop, ≤ 3) → lowpass → chopped gain. */
  private propVoice(): JunkSound['prop'] {
    const o = audioOut(this.ctx);
    if (!o) return null;
    const { ac, dest } = o;
    const g = ac.createGain();
    g.gain.value = 0;
    const chop = ac.createGain();
    chop.gain.value = 0.65;
    const depth = ac.createGain();
    depth.gain.value = 0.35;
    const lfo = ac.createOscillator();
    lfo.type = 'sine';
    lfo.frequency.value = 12;
    lfo.connect(depth).connect(chop.gain);
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 600;
    f.Q.value = 2.5;
    const os: OscillatorNode[] = [];
    const og: GainNode[] = [];
    const types: OscillatorType[] = ['sawtooth', 'square', 'sawtooth'];
    for (let k = 0; k < 3; k++) {
      const x = ac.createOscillator();
      x.type = types[k];
      x.frequency.value = 70;
      const xg = ac.createGain();
      xg.gain.value = k === 0 ? 0.5 : 0;
      x.connect(xg).connect(f);
      x.start();
      os.push(x);
      og.push(xg);
    }
    f.connect(chop).connect(g).connect(dest);
    lfo.start();
    return { g, f, o: os, og, lfo };
  }

  /** Continuous levels 0..1 (every frame; cheap: a few AudioParam writes). `prop` = motor load 0..1, `props` = count. */
  levels(jet: number, rocket: number, saw: number, prop = 0, props = 0): void {
    if (jet > 0 && !this.jet) this.jet = this.voice('jet');
    if (rocket > 0 && !this.rocket) this.rocket = this.voice('rocket');
    if (saw > 0 && !this.saw) this.saw = this.voice('saw');
    const o = audioOut(this.ctx);
    if (!o) return;
    const t = o.ac.currentTime;
    if (this.jet) {
      this.jet.g.gain.setTargetAtTime(jet * 0.32, t, 0.15);
      this.jet.o?.frequency.setTargetAtTime(2400 + jet * 2600, t, 0.3);
    }
    if (this.rocket) this.rocket.g.gain.setTargetAtTime(rocket * 0.55, t, 0.06);
    if (this.saw) this.saw.g.gain.setTargetAtTime(saw * 0.22, t, 0.05);
    if (prop > 0 && !this.prop) this.prop = this.propVoice();
    const pv = this.prop;
    if (pv) {
      pv.g.gain.setTargetAtTime(prop * 0.2, t, 0.12);
      const f0 = 52 + prop * 118;
      for (let k = 0; k < pv.o.length; k++) {
        pv.o[k].frequency.setTargetAtTime(f0 * (k === 1 ? 1.5 : 1) * (1 + k * 0.013), t, 0.25);
        if (k > 0) pv.og[k].gain.setTargetAtTime(props > k ? 0.32 : 0, t, 0.3);
      }
      pv.f.frequency.setTargetAtTime(380 + prop * 1500, t, 0.2);
      pv.lfo.frequency.setTargetAtTime(9 + prop * 34, t, 0.25);
    }
  }

  stopAll(): void {
    this.levels(0, 0, 0);
    this.setHorn(false);
  }
}
