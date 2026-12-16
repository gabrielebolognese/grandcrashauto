import type { GameContext } from '../../game/contracts';
import { audioOut, glide, noiseBuffer } from '../fleet/special/audio';

/**
 * D05 · the fire's voice (WebAudio fallback through the game's sfx bus; F11 may voice `wildfire.cluster` itself):
 * a low ROAR (looped noise through a breathing low-pass, louder and darker the bigger / nearer the blaze, a deep
 * howl while a fire whirl is close) and CRACKLE (short band-passed pops at a rate set by how close the flames are).
 * Built on first use, torn down after 4 s of silence.
 */
export class FireSound {
  private ac: AudioContext | null = null;
  private roarSrc: AudioBufferSourceNode | null = null;
  private crackSrc: AudioBufferSourceNode | null = null;
  private roarF: BiquadFilterNode | null = null;
  private roarG: GainNode | null = null;
  private howlF: BiquadFilterNode | null = null;
  private howlG: GainNode | null = null;
  private crackF: BiquadFilterNode | null = null;
  private crackG: GainNode | null = null;
  private quietT = 0;
  private popT = 0;
  private t = 0;

  constructor(private ctx: GameContext) {}

  /** roar / crackle / whirl 0..1 (targets; smoothed here). */
  update(dt: number, roar: number, crackle: number, whirl: number): void {
    const loud = roar > 0.01 || crackle > 0.01 || whirl > 0.01;
    if (!this.roarSrc) {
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
    // a breathing roar: the low-pass and the level wander slowly (a fire "breathes" in gusts)
    const breathe = 0.85 + 0.15 * Math.sin(this.t * 1.3) * Math.sin(this.t * 0.37 + 1);
    glide(this.roarG!.gain, Math.min(0.5, roar * 0.42 * breathe), ac, 0.35);
    glide(this.roarF!.frequency, 180 + 520 * Math.min(1, roar) * breathe, ac, 0.4);
    glide(this.howlG!.gain, Math.min(0.4, whirl * 0.38), ac, 0.3);
    glide(this.howlF!.frequency, 110 + 90 * whirl + 40 * Math.sin(this.t * 2.1), ac, 0.2);
    // crackle pops
    this.popT -= dt;
    if (crackle > 0.02 && this.popT <= 0) {
      this.popT = 0.025 + Math.random() * (0.22 / (0.25 + crackle));
      const t = ac.currentTime;
      const g = this.crackG!.gain;
      const a = (0.04 + Math.random() * Math.random() * 0.3) * Math.min(1, crackle);
      g.cancelScheduledValues(t);
      g.setValueAtTime(a, t);
      g.exponentialRampToValueAtTime(0.0001, t + 0.015 + Math.random() * 0.06);
      this.crackF!.frequency.setValueAtTime(900 + Math.random() * 3800, t);
    }
  }

  private build(): boolean {
    const o = audioOut(this.ctx);
    if (!o) return false;
    const ac = o.ac;
    this.ac = ac;
    const buf = noiseBuffer(ac);
    const roar = ac.createBufferSource();
    roar.buffer = buf;
    roar.loop = true;
    roar.playbackRate.value = 0.6;
    const rf = ac.createBiquadFilter();
    rf.type = 'lowpass';
    rf.frequency.value = 300;
    rf.Q.value = 0.7;
    const rg = ac.createGain();
    rg.gain.value = 0;
    roar.connect(rf).connect(rg).connect(o.dest);
    // the whirl's howl: the same noise, a resonant band low down
    const hf = ac.createBiquadFilter();
    hf.type = 'bandpass';
    hf.frequency.value = 140;
    hf.Q.value = 6;
    const hg = ac.createGain();
    hg.gain.value = 0;
    roar.connect(hf).connect(hg).connect(o.dest);
    const crack = ac.createBufferSource();
    crack.buffer = buf;
    crack.loop = true;
    crack.playbackRate.value = 1.3;
    const cf = ac.createBiquadFilter();
    cf.type = 'bandpass';
    cf.frequency.value = 2500;
    cf.Q.value = 1.4;
    const cg = ac.createGain();
    cg.gain.value = 0;
    crack.connect(cf).connect(cg).connect(o.dest);
    roar.start();
    crack.start();
    this.roarSrc = roar;
    this.crackSrc = crack;
    this.roarF = rf;
    this.roarG = rg;
    this.howlF = hf;
    this.howlG = hg;
    this.crackF = cf;
    this.crackG = cg;
    this.quietT = 0;
    return true;
  }

  private teardown(): void {
    try {
      this.roarSrc?.stop();
      this.crackSrc?.stop();
    } catch {
      /* already stopped */
    }
    for (const n of [this.roarSrc, this.crackSrc, this.roarF, this.roarG, this.howlF, this.howlG, this.crackF, this.crackG]) n?.disconnect();
    this.roarSrc = this.crackSrc = null;
    this.roarF = this.howlF = this.crackF = null;
    this.roarG = this.howlG = this.crackG = null;
    this.ac = null;
  }

  dispose(): void {
    this.teardown();
  }
}
