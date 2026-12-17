import type { GameContext } from '../../game/contracts';
import { audioOut, noiseBuffer } from '../fleet/special/audio';
import type { BikeSpec } from './defs';

interface Voice {
  ac: AudioContext;
  out: GainNode;
  o1: OscillatorNode;
  o2: OscillatorNode;
  lp: BiquadFilterNode;
  eg: GainNode;
  am: GainNode;
  lfo: OscillatorNode;
  depth: GainNode;
  wind: AudioBufferSourceNode;
  wf: BiquadFilterNode;
  wg: GainNode;
}

/**
 * V06 · Bike engine voice (WebAudio on the sfx bus until F11 voices `bikes.engine`): a firing fundamental + its octave
 * through a low-pass, pulsed by an LFO at the firing rate (a big twin thumps, a sport four screams), pitch from a
 * 6-speed rpm model, a nitro whine on top and wind noise with speed. One voice, built on first use, stopped in menus.
 */
export class BikeSound {
  private v: Voice | null = null;
  private rpm = 0;

  constructor(private ctx: GameContext) {}

  update(on: boolean, spec: BikeSpec, rpm: number, throttle: number, speed: number, boost: boolean, dt: number): void {
    if (!on) {
      this.stop();
      return;
    }
    let v = this.v;
    if (!v) {
      v = this.v = this.build();
      if (!v) return;
    }
    this.rpm += (rpm - this.rpm) * Math.min(1, dt * 10);
    const r = this.rpm;
    const t = v.ac.currentTime;
    const V = spec.voice;
    const f = V.idle + (V.red - V.idle) * r;
    v.o1.frequency.setTargetAtTime(f, t, 0.04);
    v.o2.frequency.setTargetAtTime(f * 2.01 * (boost ? 1.04 : 1), t, 0.04);
    v.lfo.frequency.setTargetAtTime(f * (V.buzz > 0.7 ? 1 : 0.5), t, 0.04);
    v.depth.gain.setTargetAtTime(0.5 * (1 - V.buzz * 0.7), t, 0.1);
    v.lp.frequency.setTargetAtTime(300 + 2600 * r * (0.4 + 0.6 * Math.max(0.2, throttle)) * (0.5 + V.buzz * 0.5), t, 0.06);
    v.eg.gain.setTargetAtTime(0.06 + 0.07 * Math.max(0.15, throttle) + 0.03 * r, t, 0.08);
    const w = Math.min(1, speed / 60);
    v.wg.gain.setTargetAtTime(0.12 * w * w, t, 0.2);
    v.wf.frequency.setTargetAtTime(400 + 1400 * w, t, 0.2);
  }

  private build(): Voice | null {
    const o = audioOut(this.ctx);
    if (!o) return null;
    const { ac, dest } = o;
    const out = ac.createGain();
    out.gain.value = 0;
    out.gain.setTargetAtTime(1, ac.currentTime, 0.25);
    out.connect(dest);
    const o1 = ac.createOscillator();
    o1.type = 'sawtooth';
    const o2 = ac.createOscillator();
    o2.type = 'square';
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.Q.value = 2.2;
    const am = ac.createGain();
    am.gain.value = 0.5;
    const lfo = ac.createOscillator();
    lfo.type = 'square';
    const depth = ac.createGain();
    depth.gain.value = 0.4;
    lfo.connect(depth);
    depth.connect(am.gain);
    const eg = ac.createGain();
    eg.gain.value = 0.08;
    const g2 = ac.createGain();
    g2.gain.value = 0.35;
    o1.connect(lp);
    o2.connect(g2);
    g2.connect(lp);
    lp.connect(am);
    am.connect(eg);
    eg.connect(out);
    const wind = ac.createBufferSource();
    wind.buffer = noiseBuffer(ac);
    wind.loop = true;
    const wf = ac.createBiquadFilter();
    wf.type = 'bandpass';
    wf.Q.value = 0.6;
    const wg = ac.createGain();
    wg.gain.value = 0;
    wind.connect(wf);
    wf.connect(wg);
    wg.connect(out);
    o1.start();
    o2.start();
    lfo.start();
    wind.start();
    return { ac, out, o1, o2, lp, eg, am, lfo, depth, wind, wf, wg };
  }

  stop(): void {
    const v = this.v;
    if (!v) return;
    this.v = null;
    const t = v.ac.currentTime;
    v.out.gain.setTargetAtTime(0, t, 0.2);
    for (const n of [v.o1, v.o2, v.lfo, v.wind]) n.stop(t + 1);
    setTimeout(() => v.out.disconnect(), 1300);
  }
}
