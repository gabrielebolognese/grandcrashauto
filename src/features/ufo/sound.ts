import type { GameContext } from '../../game/contracts';
import { UFO } from './config';

/**
 * Y04 · mothership sounds, all synthesised on the game's AudioContext (sfx bus, duck-typed like Y02's RainSound):
 * the arrival chord (a slow brass-like cluster so low it buzzes), the hull hum (held), the tractor-beam whine (held),
 * laser charge / burn, abduction "fwoops", the bay doors' groan and the death roar. Distance gains come from the caller.
 */
interface AudioInternals {
  ac?: AudioContext | null;
  mixer?: { buses?: { sfx?: { input?: AudioNode } } } | null;
}

interface HeldVoice {
  gain: GainNode;
  nodes: AudioScheduledSourceNode[];
}

export class UfoSound {
  private noise: AudioBuffer | null = null;
  private hum: HeldVoice | null = null;
  private beam: HeldVoice | null = null;

  constructor(private readonly ctx: GameContext) {}

  private out(): { ac: AudioContext; dest: AudioNode } | null {
    if (!UFO.sound) return null;
    const a = this.ctx.audio as unknown as AudioInternals;
    const ac = a?.ac;
    const dest = a?.mixer?.buses?.sfx?.input;
    if (!ac || !dest || ac.state !== 'running') return null;
    return { ac, dest };
  }

  private noiseBuf(ac: AudioContext): AudioBuffer {
    if (this.noise && this.noise.sampleRate === ac.sampleRate) return this.noise;
    const len = Math.floor(ac.sampleRate * 1.5);
    const b = ac.createBuffer(1, len, ac.sampleRate);
    const d = b.getChannelData(0);
    let s = 91813;
    for (let i = 0; i < len; i++) {
      s = (s * 16807) % 2147483647;
      d[i] = (s / 2147483647) * 2 - 1;
    }
    this.noise = b;
    return b;
  }

  private noiseSrc(ac: AudioContext, loop: boolean): AudioBufferSourceNode {
    const n = ac.createBufferSource();
    n.buffer = this.noiseBuf(ac);
    n.loop = loop;
    return n;
  }

  /** The arrival: ~11 s rising cluster chord + sub + rumble. gain 0..1 (distance). */
  arrive(gain: number): void {
    const o = this.out();
    if (!o || gain < 0.02) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.02;
    const v = gain * UFO.volume;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 3;
    lp.frequency.setValueAtTime(90, t);
    lp.frequency.exponentialRampToValueAtTime(1100, t + 6.5);
    lp.frequency.exponentialRampToValueAtTime(220, t + 12);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.22 * v, t + 5.5);
    g.gain.setValueAtTime(0.22 * v, t + 7.5);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 12.5);
    lp.connect(g).connect(dest);
    // A1 E2 A2 C#3 + a late flat-6th that sours the chord
    const freqs = [55, 82.4, 110, 138.6, 87.3];
    for (let i = 0; i < freqs.length; i++) {
      for (const det of [-7, 6]) {
        const osc = ac.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = freqs[i];
        osc.detune.value = det + (i === 4 ? -20 : 0);
        const og = ac.createGain();
        og.gain.value = i === 4 ? 0 : 0.5;
        if (i === 4) {
          og.gain.setValueAtTime(0, t + 4);
          og.gain.linearRampToValueAtTime(0.45, t + 7);
        }
        osc.connect(og).connect(lp);
        osc.start(t);
        osc.stop(t + 12.6);
      }
    }
    const sub = ac.createOscillator();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(24, t);
    sub.frequency.linearRampToValueAtTime(29, t + 8);
    const sg = ac.createGain();
    sg.gain.setValueAtTime(0.0001, t);
    sg.gain.exponentialRampToValueAtTime(0.5 * v, t + 6);
    sg.gain.exponentialRampToValueAtTime(0.0001, t + 12.5);
    sub.connect(sg).connect(dest);
    sub.start(t);
    sub.stop(t + 12.6);
    const n = this.noiseSrc(ac, true);
    const nb = ac.createBiquadFilter();
    nb.type = 'lowpass';
    nb.frequency.value = 160;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.35 * v, t + 7);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 12);
    n.connect(nb).connect(ng).connect(dest);
    n.start(t);
    n.stop(t + 12.2);
  }

  /** The hull hum (held while it lives): call every few frames with the distance gain (0 = silent). */
  setHum(gain: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    if (!this.hum && gain > 0.01) {
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 260;
      const g = ac.createGain();
      g.gain.value = 0.0001;
      lp.connect(g).connect(dest);
      const nodes: AudioScheduledSourceNode[] = [];
      for (const [f, ty] of [[41, 'sawtooth'], [61.5, 'sawtooth'], [82.2, 'triangle']] as [number, OscillatorType][]) {
        const osc = ac.createOscillator();
        osc.type = ty;
        osc.frequency.value = f;
        osc.connect(lp);
        osc.start();
        nodes.push(osc);
      }
      // a slow beating wobble
      const lfo = ac.createOscillator();
      lfo.frequency.value = 0.31;
      const lg = ac.createGain();
      lg.gain.value = 60;
      lfo.connect(lg).connect(lp.frequency);
      lfo.start();
      nodes.push(lfo);
      this.hum = { gain: g, nodes };
    }
    if (this.hum) this.hum.gain.gain.setTargetAtTime(Math.max(0.0001, 0.12 * gain * UFO.volume), ac.currentTime, 0.4);
  }

  /** The tractor-beam whine (held): gain 0 = silent. */
  setBeam(gain: number): void {
    const o = this.out();
    if (!o) return;
    const { ac, dest } = o;
    if (!this.beam && gain > 0.01) {
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 520;
      bp.Q.value = 2;
      const g = ac.createGain();
      g.gain.value = 0.0001;
      const trem = ac.createGain();
      trem.gain.value = 0.6;
      bp.connect(trem).connect(g).connect(dest);
      const nodes: AudioScheduledSourceNode[] = [];
      for (const f of [220, 331, 442.5]) {
        const osc = ac.createOscillator();
        osc.type = 'sine';
        osc.frequency.value = f;
        osc.connect(bp);
        osc.start();
        nodes.push(osc);
      }
      const n = this.noiseSrc(ac, true);
      const nf = ac.createBiquadFilter();
      nf.type = 'highpass';
      nf.frequency.value = 3000;
      const ngn = ac.createGain();
      ngn.gain.value = 0.08;
      n.connect(nf).connect(ngn).connect(g);
      n.start();
      nodes.push(n);
      const lfo = ac.createOscillator();
      lfo.frequency.value = 6.5;
      const lg = ac.createGain();
      lg.gain.value = 0.4;
      lfo.connect(lg).connect(trem.gain);
      lfo.start();
      nodes.push(lfo);
      this.beam = { gain: g, nodes };
    }
    if (this.beam) this.beam.gain.gain.setTargetAtTime(Math.max(0.0001, 0.16 * gain * UFO.volume), ac.currentTime, 0.15);
  }

  /** Laser charge: a rising whine over `s` seconds. */
  laserCharge(s: number, gain: number): void {
    const o = this.out();
    if (!o || gain < 0.02) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const osc = ac.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(260, t);
    osc.frequency.exponentialRampToValueAtTime(2600, t + s);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.12 * gain * UFO.volume, t + s * 0.9);
    g.gain.exponentialRampToValueAtTime(0.0001, t + s + 0.08);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + s + 0.1);
  }

  /** Laser burn: a buzzing sear for `s` seconds. */
  laserBurn(s: number, gain: number): void {
    const o = this.out();
    if (!o || gain < 0.02) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const v = gain * UFO.volume;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.2 * v, t + 0.05);
    g.gain.setValueAtTime(0.2 * v, t + s - 0.3);
    g.gain.exponentialRampToValueAtTime(0.0001, t + s);
    g.connect(dest);
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.value = 118;
    const am = ac.createGain();
    am.gain.value = 0.5;
    const lfo = ac.createOscillator();
    lfo.type = 'square';
    lfo.frequency.value = 47;
    const lg = ac.createGain();
    lg.gain.value = 0.5;
    lfo.connect(lg).connect(am.gain);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1800;
    osc.connect(am).connect(lp).connect(g);
    const n = this.noiseSrc(ac, true);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 2400;
    bp.Q.value = 0.8;
    const ng = ac.createGain();
    ng.gain.value = 0.5;
    n.connect(bp).connect(ng).connect(g);
    for (const nd of [osc, lfo, n] as AudioScheduledSourceNode[]) {
      nd.start(t);
      nd.stop(t + s + 0.05);
    }
  }

  /** Something vanished into the hull: an upward "fwoop". */
  abduct(gain: number): void {
    const o = this.out();
    if (!o || gain < 0.03) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const osc = ac.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(380, t);
    osc.frequency.exponentialRampToValueAtTime(1900, t + 0.28);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.14 * gain * UFO.volume, t + 0.05);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.32);
    osc.connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 0.35);
  }

  /** The bay doors grind open (6 s). */
  doors(gain: number): void {
    const o = this.out();
    if (!o || gain < 0.02) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const v = gain * UFO.volume;
    const osc = ac.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(72, t);
    osc.frequency.linearRampToValueAtTime(44, t + 6);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 340;
    bp.Q.value = 6;
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.3 * v, t + 0.6);
    g.gain.setValueAtTime(0.3 * v, t + 5.2);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 6.4);
    osc.connect(bp).connect(g).connect(dest);
    osc.start(t);
    osc.stop(t + 6.5);
    // clanks at the start and the end
    for (const at of [0, 5.9]) {
      const n = this.noiseSrc(ac, false);
      const f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 900;
      f.Q.value = 4;
      const ng = ac.createGain();
      ng.gain.setValueAtTime(0.0001, t + at);
      ng.gain.exponentialRampToValueAtTime(0.5 * v, t + at + 0.01);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.5);
      n.connect(f).connect(ng).connect(dest);
      n.start(t + at);
      n.stop(t + at + 0.55);
    }
  }

  /** The death fall: a long descending roar (s seconds). */
  death(s: number, gain: number): void {
    const o = this.out();
    if (!o || gain < 0.02) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const v = gain * UFO.volume;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900, t);
    lp.frequency.exponentialRampToValueAtTime(180, t + s);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.3 * v, t + 0.8);
    g.gain.setValueAtTime(0.3 * v, t + s - 1);
    g.gain.exponentialRampToValueAtTime(0.0001, t + s + 0.5);
    lp.connect(g).connect(dest);
    for (const [f0, f1] of [[96, 31], [143, 44], [118, 37]]) {
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f0, t);
      osc.frequency.exponentialRampToValueAtTime(f1, t + s);
      osc.connect(lp);
      osc.start(t);
      osc.stop(t + s + 0.6);
    }
    const n = this.noiseSrc(ac, true);
    const nf = ac.createBiquadFilter();
    nf.type = 'bandpass';
    nf.frequency.value = 600;
    const ng = ac.createGain();
    ng.gain.value = 0.6;
    n.connect(nf).connect(ng).connect(g);
    n.start(t);
    n.stop(t + s + 0.6);
  }

  /** Stop every held voice (dismiss / dispose). */
  stopAll(): void {
    for (const v of [this.hum, this.beam]) {
      if (!v) continue;
      try {
        const ac = v.gain.context;
        v.gain.gain.setTargetAtTime(0.0001, ac.currentTime, 0.2);
        for (const n of v.nodes) n.stop(ac.currentTime + 1);
      } catch {
        /* context closed */
      }
    }
    this.hum = this.beam = null;
  }
}
