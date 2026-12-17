import type * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { audioOut, glide, noiseBuffer } from '../fleet/special/audio';

/**
 * T6-N03 · Colossus sounds on top of V04's MachineSound (drone + track clatter): the belt's rubble roar (looped
 * noise, level by the pieces riding) and steel groans (a detuned saw pair sliding down through a resonant band-pass:
 * the lattice flexing when it tilts, slews hard, or goes over). WebAudio, no assets; silent until audio runs.
 */
export class ColossusSound {
  private v: { ac: AudioContext; out: GainNode; src: AudioBufferSourceNode; lp: BiquadFilterNode; am: GainNode; lfo: OscillatorNode } | null = null;
  private groanCd = 0;

  constructor(private ctx: GameContext) {}

  /** belt 0..1 (pieces / capacity), wheel on, k = overall level (distance). */
  update(on: boolean, belt: number, wheel: boolean, dt: number): void {
    this.groanCd -= dt;
    if (!on) {
      this.stop();
      return;
    }
    let v = this.v;
    if (!v) {
      v = this.v = this.build();
      if (!v) return;
    }
    const lvl = Math.min(1, belt * 1.6) * 0.16 + (wheel ? 0.04 : 0);
    glide(v.out.gain, lvl, v.ac, 0.3);
    glide(v.lp.frequency, 260 + belt * 500, v.ac, 0.3);
    glide(v.lfo.frequency, wheel ? 6 : 2, v.ac, 0.3);
  }

  private build(): ColossusSound['v'] {
    const o = audioOut(this.ctx);
    if (!o) return null;
    const { ac, dest } = o;
    const out = ac.createGain();
    out.gain.value = 0;
    out.connect(dest);
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac);
    src.loop = true;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 300;
    lp.Q.value = 0.8;
    const am = ac.createGain();
    am.gain.value = 0.7;
    const lfo = ac.createOscillator();
    lfo.type = 'triangle';
    lfo.frequency.value = 3;
    const depth = ac.createGain();
    depth.gain.value = 0.3;
    lfo.connect(depth);
    depth.connect(am.gain);
    src.connect(lp);
    lp.connect(am);
    am.connect(out);
    src.start();
    lfo.start();
    return { ac, out, src, lp, am, lfo };
  }

  /** A steel groan (k 0..1.5), rate-limited. */
  groan(k: number, at: THREE.Vector3 | null = null, force = false): void {
    if (!force && this.groanCd > 0) return;
    this.groanCd = 3 + Math.random() * 3;
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    let g0 = 0.22 * k;
    if (at) g0 /= 1 + this.ctx.engine.camera.position.distanceTo(at) / 250;
    if (g0 < 0.01) return;
    const t = ac.currentTime + 0.02;
    const dur = 1.6 + Math.random() * 1.4;
    const f0 = 70 + Math.random() * 50;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 7;
    bp.frequency.setValueAtTime(420 + Math.random() * 300, t);
    bp.frequency.exponentialRampToValueAtTime(160, t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(g0, t + 0.25);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    bp.connect(g);
    g.connect(dest);
    for (const det of [0, 0.7]) {
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(f0 + det, t);
      osc.frequency.exponentialRampToValueAtTime((f0 + det) * 0.55, t + dur);
      osc.connect(bp);
      osc.start(t);
      osc.stop(t + dur + 0.05);
    }
  }

  /** Two long blasts of a deep two-tone horn (the machine about to move, like the real ones). */
  horn(at: THREE.Vector3 | null = null): void {
    const o = audioOut(this.ctx);
    if (!o) return;
    const { ac, dest } = o;
    let g0 = 0.3;
    if (at) g0 /= 1 + this.ctx.engine.camera.position.distanceTo(at) / 400;
    if (g0 < 0.01) return;
    const t0 = ac.currentTime + 0.02;
    for (let b = 0; b < 2; b++) {
      const t = t0 + b * 1.25;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 700;
      lp.Q.value = 1.2;
      const g = ac.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(g0, t + 0.08);
      g.gain.setValueAtTime(g0, t + 0.85);
      g.gain.exponentialRampToValueAtTime(0.001, t + 1.05);
      lp.connect(g);
      g.connect(dest);
      for (const f of [92, 116.5]) {
        const osc = ac.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(f * 0.97, t);
        osc.frequency.linearRampToValueAtTime(f, t + 0.12);
        osc.connect(lp);
        osc.start(t);
        osc.stop(t + 1.1);
      }
    }
  }

  stop(): void {
    const v = this.v;
    if (!v) return;
    this.v = null;
    const t = v.ac.currentTime;
    v.out.gain.setTargetAtTime(0, t, 0.2);
    v.src.stop(t + 1);
    v.lfo.stop(t + 1);
    setTimeout(() => v.out.disconnect(), 1300);
  }
}
