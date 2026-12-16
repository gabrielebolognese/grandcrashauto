import type { GameContext } from '../../game/contracts';
import { audioOut, glide, noiseBuffer } from '../fleet/special/audio';
import { RAILS } from './config';

/**
 * R03 · Train sounds through the game's AudioContext + sfx bus (no assets; silent until audio runs):
 *  - horn: a three-chime chord (original voicing) with a soft attack, held while the horn is on (any train near you)
 *  - rumble: filtered noise following the nearest rolling train (speed, distance)
 *  - clickety-clack: wheel clicks over the rail joints of the nearest car, timed by its speed
 *  - squeal: brake shoes at speed (emergency / runaway sparks)
 *  - diesel: the loco you drive (pitch and grit with the lever)
 * F11 may voice `rails.horn` with Doppler later; these stay as the fallback.
 */

interface Voice {
  out: GainNode;
}

export interface RailSoundIn {
  /** Nearest rolling train: distance to the camera (m), speed (m/s). */
  dist: number;
  speed: number;
  /** A horn within earshot: its distance (m), or Infinity. */
  hornDist: number;
  /** Brake squeal level 0..1 (nearest train) and the driven loco's lever (−1..1) + speed, or null when not driving. */
  squeal: number;
  drive: { lever: number; speed: number } | null;
}

export class RailSound {
  private ac: AudioContext | null = null;
  private horn: (Voice & { oscs: OscillatorNode[] }) | null = null;
  private rumble: (Voice & { lp: BiquadFilterNode; src: AudioBufferSourceNode }) | null = null;
  private squealV: (Voice & { oscs: OscillatorNode[]; lfo: OscillatorNode }) | null = null;
  private diesel: (Voice & { osc: OscillatorNode; osc2: OscillatorNode; lp: BiquadFilterNode }) | null = null;
  private clackPhase = 0;

  constructor(private ctx: GameContext) {}

  private ensure(): { ac: AudioContext; dest: AudioNode } | null {
    const o = audioOut(this.ctx);
    if (!o) return null;
    if (this.ac !== o.ac) {
      this.stop();
      this.ac = o.ac;
      this.build(o.ac, o.dest);
    }
    return o;
  }

  private build(ac: AudioContext, dest: AudioNode): void {
    // horn: three detuned saws → band-pass → gain
    {
      const out = ac.createGain();
      out.gain.value = 0;
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 720;
      bp.Q.value = 0.7;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 2400;
      const oscs: OscillatorNode[] = [];
      for (const f of [277.2, 349.2, 415.3]) {
        const o = ac.createOscillator();
        o.type = 'sawtooth';
        o.frequency.value = f;
        o.detune.value = (Math.random() - 0.5) * 8;
        const g = ac.createGain();
        g.gain.value = 0.3;
        o.connect(g).connect(bp);
        o.start();
        oscs.push(o);
      }
      bp.connect(lp).connect(out).connect(dest);
      this.horn = { out, oscs };
    }
    // rumble: looping noise → low-pass
    {
      const src = ac.createBufferSource();
      src.buffer = noiseBuffer(ac);
      src.loop = true;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 180;
      lp.Q.value = 0.9;
      const out = ac.createGain();
      out.gain.value = 0;
      src.connect(lp).connect(out).connect(dest);
      src.start();
      this.rumble = { out, lp, src };
    }
    // squeal: two sines with a fast tremolo
    {
      const out = ac.createGain();
      out.gain.value = 0;
      const trem = ac.createGain();
      trem.gain.value = 0.6;
      const lfo = ac.createOscillator();
      lfo.frequency.value = 13;
      const lfoG = ac.createGain();
      lfoG.gain.value = 0.4;
      lfo.connect(lfoG).connect(trem.gain);
      lfo.start();
      const oscs: OscillatorNode[] = [];
      for (const f of [2380, 3170]) {
        const o = ac.createOscillator();
        o.type = 'sine';
        o.frequency.value = f;
        const g = ac.createGain();
        g.gain.value = 0.18;
        o.connect(g).connect(trem);
        o.start();
        oscs.push(o);
      }
      trem.connect(out).connect(dest);
      this.squealV = { out, oscs, lfo };
    }
    // diesel: two saws (fundamental + a rough fifth) → low-pass
    {
      const out = ac.createGain();
      out.gain.value = 0;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 220;
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.value = 34;
      const osc2 = ac.createOscillator();
      osc2.type = 'square';
      osc2.frequency.value = 51;
      const g2 = ac.createGain();
      g2.gain.value = 0.25;
      osc.connect(lp);
      osc2.connect(g2).connect(lp);
      lp.connect(out).connect(dest);
      osc.start();
      osc2.start();
      this.diesel = { out, osc, osc2, lp };
    }
  }

  update(dt: number, s: RailSoundIn): void {
    const o = this.ensure();
    if (!o) return;
    const ac = o.ac;
    // horn
    if (this.horn) {
      const g = s.hornDist < 2500 ? RAILS.hornGain / (1 + s.hornDist / 90) : 0;
      glide(this.horn.out.gain, g, ac, g > 0 ? 0.04 : 0.12);
    }
    // rumble + clack: the nearest rolling train
    const near = s.dist < 600 && s.speed > 0.5;
    const k = near ? Math.min(1, s.speed / 30) / (1 + s.dist / 45) : 0;
    if (this.rumble) {
      glide(this.rumble.out.gain, 0.55 * k, ac, 0.15);
      glide(this.rumble.lp.frequency, 120 + Math.min(1, s.speed / 40) * 420, ac, 0.2);
    }
    if (near && k > 0.02) {
      this.clackPhase += (s.speed * dt) / 18.3;
      if (this.clackPhase >= 1) {
        this.clackPhase -= Math.floor(this.clackPhase);
        const gap = 2.1 / Math.max(2, s.speed);
        this.click(ac, o.dest, 0, k);
        this.click(ac, o.dest, gap, k * 0.85);
        const bogieGap = 12 / Math.max(2, s.speed);
        if (bogieGap < 0.8) {
          this.click(ac, o.dest, bogieGap, k * 0.7);
          this.click(ac, o.dest, bogieGap + gap, k * 0.6);
        }
      }
    }
    if (this.squealV) glide(this.squealV.out.gain, Math.min(1, s.squeal) * 0.22, ac, 0.1);
    if (this.diesel) {
      const d = s.drive;
      if (d) {
        const lever = Math.max(0, d.lever);
        glide(this.diesel.out.gain, 0.16 + lever * 0.16, ac, 0.2);
        glide(this.diesel.osc.frequency, 30 + lever * 26 + Math.min(10, d.speed * 0.15), ac, 0.4);
        glide(this.diesel.osc2.frequency, 45 + lever * 39, ac, 0.4);
        glide(this.diesel.lp.frequency, 180 + lever * 380, ac, 0.3);
      } else glide(this.diesel.out.gain, 0, ac, 0.3);
    }
  }

  private click(ac: AudioContext, dest: AudioNode, at: number, k: number): void {
    const t = ac.currentTime + 0.005 + at;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 900 + Math.random() * 500;
    bp.Q.value = 2.5;
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.5 * k, t + 0.004);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.07);
    src.connect(bp).connect(g).connect(dest);
    src.start(t, Math.random() * 1.5);
    src.stop(t + 0.08);
  }

  /** One crash crunch (derail impacts): metal noise burst + thump. */
  crunch(k: number): void {
    const o = this.ensure();
    if (!o) return;
    const { ac, dest } = o;
    const t = ac.currentTime + 0.01;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(3200, t);
    lp.frequency.exponentialRampToValueAtTime(240, t + 0.7);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.7 * k, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.9);
    src.connect(lp).connect(g).connect(dest);
    src.start(t, Math.random());
    src.stop(t + 1);
    const th = ac.createOscillator();
    th.type = 'sine';
    th.frequency.setValueAtTime(70, t);
    th.frequency.exponentialRampToValueAtTime(30, t + 0.5);
    const g2 = ac.createGain();
    g2.gain.setValueAtTime(0.9 * k, t);
    g2.gain.exponentialRampToValueAtTime(0.001, t + 0.6);
    th.connect(g2).connect(dest);
    th.start(t);
    th.stop(t + 0.65);
  }

  stop(): void {
    const kill = (v: { out: GainNode } | null, nodes: AudioScheduledSourceNode[]) => {
      if (!v) return;
      for (const n of nodes) {
        try {
          n.stop();
        } catch {
          /* not started */
        }
      }
      v.out.disconnect();
    };
    kill(this.horn, this.horn?.oscs ?? []);
    kill(this.rumble, this.rumble ? [this.rumble.src] : []);
    kill(this.squealV, this.squealV ? [...this.squealV.oscs, this.squealV.lfo] : []);
    kill(this.diesel, this.diesel ? [this.diesel.osc, this.diesel.osc2] : []);
    this.horn = this.rumble = this.squealV = this.diesel = null;
    this.ac = null;
  }
}
