import type { GameContext } from '../../game/contracts';
import { audioOut, glide, noiseBuffer } from '../fleet/special/audio';

/**
 * B05-b · the desert's wind voice (WebAudio through the game's sfx bus; F11 may take it over: listen to
 * `desert.haboob` { phase } and read `ctx.features.desert`):
 *  - ROAR: the haboob wall coming in: a deep, swelling rumble (low-passed noise + a sub band) that grows over the last
 *    4 km of its approach, peaks as the wall passes over you, then drops into…
 *  - HISS: sand blasting everything: a bright band of noise, gusting;
 *  - HOWL: a resonant whistle that sweeps with the gusts (wind in the wires / around the car).
 * The sandstorm weather (dust) plays the hiss + howl at a lower level anywhere. Built on first use, torn down after 4 s
 * of silence. Volumes follow the sfx bus (settings).
 */
export class DesertWind {
  private ac: AudioContext | null = null;
  private srcA: AudioBufferSourceNode | null = null;
  private srcB: AudioBufferSourceNode | null = null;
  private roarF: BiquadFilterNode | null = null;
  private roarG: GainNode | null = null;
  private subF: BiquadFilterNode | null = null;
  private subG: GainNode | null = null;
  private hissF: BiquadFilterNode | null = null;
  private hissG: GainNode | null = null;
  private howlF: BiquadFilterNode | null = null;
  private howlG: GainNode | null = null;
  private quietT = 0;
  private t = 0;
  /** Last levels (debug / feature state). */
  readonly level = { roar: 0, hiss: 0, howl: 0 };

  constructor(private ctx: GameContext) {}

  /**
   * @param wall 0..1 the haboob wall's nearness (approach → 1 at the front)
   * @param inside 0..1 how deep in the dust (haboob)
   * @param dust 0..1 sandstorm weather dust at the camera
   * @param gust 0..1 gustiness (weather gust / wind)
   */
  update(dt: number, wall: number, inside: number, dust: number, gust: number): void {
    const roar = Math.min(1, wall);
    const hiss = Math.min(1, Math.max(inside, dust * 0.75, wall * 0.35));
    const howl = Math.min(1, Math.max(inside * 0.8, dust * 0.6) * (0.45 + 0.55 * gust));
    this.level.roar = roar;
    this.level.hiss = hiss;
    this.level.howl = howl;
    const loud = roar > 0.01 || hiss > 0.01;
    if (!this.srcA) {
      if (!loud) return;
      if (!this.build()) return;
    }
    const ac = this.ac!;
    this.t += dt;
    if (!loud) {
      this.quietT += dt;
      if (this.quietT > 4) {
        this.teardown();
        return;
      }
    } else this.quietT = 0;
    const t = this.t;
    // the wall breathes: slow surges (billows rolling over), the gusts on top
    const surge = 0.8 + 0.2 * Math.sin(t * 0.9) * Math.sin(t * 0.23 + 2);
    const g = 0.75 + 0.25 * Math.sin(t * 2.7 + Math.sin(t * 0.6) * 2) * (0.4 + 0.6 * gust);
    glide(this.roarG!.gain, Math.min(0.55, roar * roar * 0.5 * surge), ac, 0.4);
    glide(this.roarF!.frequency, 140 + 420 * roar * surge, ac, 0.5);
    glide(this.subG!.gain, Math.min(0.6, roar * 0.55 * surge), ac, 0.5);
    glide(this.hissG!.gain, Math.min(0.32, hiss * 0.26 * g), ac, 0.25);
    glide(this.hissF!.frequency, 2600 + 2200 * hiss * g, ac, 0.3);
    glide(this.howlG!.gain, Math.min(0.2, howl * 0.16), ac, 0.3);
    glide(this.howlF!.frequency, 320 + 380 * g * (0.5 + 0.5 * gust) + 60 * Math.sin(t * 1.7), ac, 0.35);
  }

  private build(): boolean {
    const o = audioOut(this.ctx);
    if (!o) return false;
    const ac = o.ac;
    this.ac = ac;
    const buf = noiseBuffer(ac);
    const a = ac.createBufferSource();
    a.buffer = buf;
    a.loop = true;
    a.playbackRate.value = 0.5;
    const b = ac.createBufferSource();
    b.buffer = buf;
    b.loop = true;
    b.playbackRate.value = 1.17;
    const mk = (type: BiquadFilterType, f: number, q: number) => {
      const n = ac.createBiquadFilter();
      n.type = type;
      n.frequency.value = f;
      n.Q.value = q;
      return n;
    };
    const gain = () => {
      const n = ac.createGain();
      n.gain.value = 0;
      return n;
    };
    this.roarF = mk('lowpass', 200, 0.8);
    this.roarG = gain();
    a.connect(this.roarF).connect(this.roarG).connect(o.dest);
    this.subF = mk('lowpass', 70, 1.2);
    this.subG = gain();
    a.connect(this.subF).connect(this.subG).connect(o.dest);
    this.hissF = mk('bandpass', 3500, 0.9);
    this.hissG = gain();
    b.connect(this.hissF).connect(this.hissG).connect(o.dest);
    this.howlF = mk('bandpass', 420, 9);
    this.howlG = gain();
    b.connect(this.howlF).connect(this.howlG).connect(o.dest);
    a.start();
    b.start(0, 0.7);
    this.srcA = a;
    this.srcB = b;
    this.quietT = 0;
    return true;
  }

  private teardown(): void {
    try {
      this.srcA?.stop();
      this.srcB?.stop();
    } catch {
      /* already stopped */
    }
    for (const n of [this.srcA, this.srcB, this.roarF, this.roarG, this.subF, this.subG, this.hissF, this.hissG, this.howlF, this.howlG]) n?.disconnect();
    this.srcA = this.srcB = null;
    this.roarF = this.subF = this.hissF = this.howlF = null;
    this.roarG = this.subG = this.hissG = this.howlG = null;
    this.ac = null;
  }

  dispose(): void {
    this.teardown();
  }
}
