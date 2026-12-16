import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { ANIMALS } from './config';

/**
 * C05 bird sounds: a tiny procedural synth on the game's AudioContext (the private `ctx.audio.ac` the weapon and
 * airstrike synths read). Wing FLUTTER (band-passed noise clapping at ~18 Hz: a flock bursting into the air), GULL
 * cries (a saw through a formant, "kee-ow"), the THUMP of a bird strike. TODO(F11): the audio lane may take these over.
 */
const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class BirdSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!ANIMALS.sound) return false;
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.5);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * ANIMALS.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  private place(pos: THREE.Vector3, ref: number): { gain: number; pan: number } {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(pos).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    return { gain: ref / (ref + dist), pan };
  }

  private voice(gain: number, pan: number, dur: number): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 10) return null;
    this.voices++;
    const g = ac.createGain();
    g.gain.value = gain;
    const p = ac.createStereoPanner();
    p.pan.value = pan;
    g.connect(p);
    p.connect(this.out!);
    window.setTimeout(() => {
      this.voices--;
      try {
        g.disconnect();
        p.disconnect();
      } catch {
        /* gone */
      }
    }, (dur + 0.2) * 1000);
    return g;
  }

  /** A flock bursting into the air: n birds (loudness), big = gulls / geese (lower, slower claps). */
  flutter(pos: THREE.Vector3, n: number, big = false): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(pos, 60);
    const lvl = gain * Math.min(1, 0.25 + Math.sqrt(n) * 0.05);
    if (lvl < 0.02) return;
    const dur = 1.3 + Math.min(1, n / 400);
    const g = this.voice(lvl, pan, dur);
    if (!g) return;
    const ac = this.ac!, t = ac.currentTime + 0.01;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = big ? 900 : 2200;
    bp.Q.value = 0.8;
    const am = ac.createGain();
    am.gain.value = 0.5;
    const lfo = ac.createOscillator();
    lfo.frequency.value = big ? 7 : 17 + Math.random() * 4;
    const lfoG = ac.createGain();
    lfoG.gain.value = 0.5;
    lfo.connect(lfoG);
    lfoG.connect(am.gain);
    const env = ac.createGain();
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(1, t + 0.06);
    env.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(bp);
    bp.connect(am);
    am.connect(env);
    env.connect(g);
    src.start(t, Math.random() * 0.5);
    src.stop(t + dur + 0.05);
    lfo.start(t);
    lfo.stop(t + dur + 0.05);
  }

  /** A gull's "kee-ow" (two calls). */
  cry(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(pos, 45);
    if (gain < 0.05) return;
    const g = this.voice(gain * 0.35, pan, 1.1);
    if (!g) return;
    const ac = this.ac!;
    const f0 = 1300 + Math.random() * 500;
    for (let k = 0; k < 2; k++) {
      const t = ac.currentTime + 0.02 + k * (0.42 + Math.random() * 0.1);
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(f0 * 0.8, t);
      o.frequency.linearRampToValueAtTime(f0 * 1.35, t + 0.09);
      o.frequency.exponentialRampToValueAtTime(f0 * 0.62, t + 0.36);
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 2400;
      bp.Q.value = 2.5;
      const e = ac.createGain();
      e.gain.setValueAtTime(0, t);
      e.gain.linearRampToValueAtTime(0.8, t + 0.04);
      e.gain.exponentialRampToValueAtTime(0.001, t + 0.38);
      o.connect(bp);
      bp.connect(e);
      e.connect(g);
      o.start(t);
      o.stop(t + 0.4);
    }
  }

  /** Bird strike: a dull thump into the intake + a burst of feathers' flutter. */
  thump(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(pos, 80);
    const g = this.voice(Math.max(0.15, gain), pan, 0.6);
    if (!g) return;
    const ac = this.ac!, t = ac.currentTime + 0.01;
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(140, t);
    o.frequency.exponentialRampToValueAtTime(45, t + 0.25);
    const e = ac.createGain();
    e.gain.setValueAtTime(1, t);
    e.gain.exponentialRampToValueAtTime(0.001, t + 0.4);
    o.connect(e);
    e.connect(g);
    o.start(t);
    o.stop(t + 0.45);
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 700;
    const e2 = ac.createGain();
    e2.gain.setValueAtTime(0.7, t);
    e2.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
    src.connect(lp);
    lp.connect(e2);
    e2.connect(g);
    src.start(t, Math.random());
    src.stop(t + 0.32);
  }
}
