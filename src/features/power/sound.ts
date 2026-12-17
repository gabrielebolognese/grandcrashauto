import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { POWER } from './config';

/**
 * S11 · power sounds, a tiny procedural synth on the game's AudioContext (the private `ctx.audio.ac` other T5 synths
 * read; TODO(F11): the audio lane may take these over): an arc flash (crackling noise bursts over a 50 Hz buzz), a steel
 * groan (a falling pylon / tower), a blade whoosh (band-passed noise sweeping down) and a deep thud.
 */

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class PowerSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!POWER.sound) return false;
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
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * POWER.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  private place(p: THREE.Vector3, ref: number): { gain: number; pan: number } {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(p).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.6 : 0;
    return { gain: ref / (ref + dist), pan };
  }

  private voice(gain: number, pan: number, dur: number): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 10 || gain < 0.004) return null;
    this.voices++;
    const g = ac.createGain();
    g.gain.value = 0;
    const p = ac.createStereoPanner();
    p.pan.value = pan;
    g.connect(p).connect(this.out!);
    setTimeout(() => {
      this.voices--;
      try {
        p.disconnect();
      } catch {
        /* gone */
      }
    }, (dur + 0.2) * 1000);
    return g;
  }

  private noiseSrc(rate = 1): AudioBufferSourceNode {
    const s = this.ac!.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    s.playbackRate.value = rate;
    return s;
  }

  /** Arc flash: crackle bursts + mains buzz. */
  zap(p: THREE.Vector3, k = 1): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 180);
    const dur = 0.9;
    const g = this.voice(gain * k, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const n = this.noiseSrc(1.6);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 1800;
    n.connect(hp).connect(g);
    g.gain.setValueAtTime(0, t);
    // crackle: a few random bursts
    let at = t;
    for (let i = 0; i < 7; i++) {
      const a = 0.25 + Math.random() * 0.75;
      g.gain.setValueAtTime(a, at);
      g.gain.exponentialRampToValueAtTime(0.02, at + 0.03 + Math.random() * 0.05);
      at += 0.04 + Math.random() * 0.1;
    }
    g.gain.linearRampToValueAtTime(0, t + dur);
    const buzz = ac.createOscillator();
    buzz.type = 'sawtooth';
    buzz.frequency.value = 100;
    const bg = ac.createGain();
    bg.gain.setValueAtTime(0.18, t);
    bg.gain.exponentialRampToValueAtTime(0.001, t + dur);
    buzz.connect(bg).connect(g);
    n.start(t, Math.random());
    n.stop(t + dur);
    buzz.start(t);
    buzz.stop(t + dur);
  }

  /** Steel groan of a falling tower (pitch falls). */
  groan(p: THREE.Vector3, big = 1): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 260);
    const dur = 2.2;
    const g = this.voice(gain * 0.55, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(90 / big, t);
    o.frequency.exponentialRampToValueAtTime(38 / big, t + dur);
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 260;
    f.Q.value = 3;
    o.connect(f).connect(g);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.8, t + 0.25);
    g.gain.linearRampToValueAtTime(0.5, t + 1.4);
    g.gain.linearRampToValueAtTime(0, t + dur);
    o.start(t);
    o.stop(t + dur);
  }

  /** A blade sweeping past. */
  whoosh(p: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 120);
    const dur = 0.7;
    const g = this.voice(gain * 0.8, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const n = this.noiseSrc(1);
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 2.5;
    f.frequency.setValueAtTime(1400, t);
    f.frequency.exponentialRampToValueAtTime(300, t + dur);
    n.connect(f).connect(g);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.9, t + 0.15);
    g.gain.linearRampToValueAtTime(0, t + dur);
    n.start(t, Math.random());
    n.stop(t + dur);
  }

  /** Deep landing thud. */
  thud(p: THREE.Vector3, k = 1): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 320);
    const dur = 1.1;
    const g = this.voice(gain * Math.min(1.2, k), pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(70, t);
    o.frequency.exponentialRampToValueAtTime(28, t + dur);
    o.connect(g);
    const n = this.noiseSrc(0.4);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 500;
    n.connect(lp).connect(g);
    g.gain.setValueAtTime(1, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.start(t);
    o.stop(t + dur);
    n.start(t, Math.random());
    n.stop(t + dur);
  }
}
