import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { PORTS } from './config';

/**
 * T5-N03 · port sounds: a tiny procedural synth on the game's AudioContext (the private `ctx.audio.ac` other T5 synths
 * read; TODO(F11): the audio lane may take these over): the long steel groan of a 90 m crane going over (two detuned
 * saws sliding down through a resonant band, ~4 s), a steel clang (crane into crane), a deep thud, a box crash, and
 * the rubber-duck squeak chorus of a duck spill.
 */

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class PortSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!PORTS.sound) return false;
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
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * PORTS.volume;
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
    if (this.voices > 12 || gain < 0.004) return null;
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
    }, (dur + 0.3) * 1000);
    return g;
  }

  private noiseSrc(rate = 1): AudioBufferSourceNode {
    const s = this.ac!.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    s.playbackRate.value = rate;
    return s;
  }

  /** The long groan of a gantry crane going over. */
  groan(p: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 420);
    const dur = 4.2;
    const g = this.voice(gain * 0.6, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 4;
    f.frequency.setValueAtTime(420, t);
    f.frequency.exponentialRampToValueAtTime(140, t + dur);
    f.connect(g);
    for (const det of [1, 1.013]) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(74 * det, t);
      o.frequency.linearRampToValueAtTime(96 * det, t + 0.9);
      o.frequency.exponentialRampToValueAtTime(31 * det, t + dur);
      o.connect(f);
      o.start(t);
      o.stop(t + dur);
    }
    // rivets popping
    const n = this.noiseSrc(2.2);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2500;
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0, t);
    for (let i = 0, at = t + 0.4; i < 9; i++, at += 0.2 + Math.random() * 0.35) {
      ng.gain.setValueAtTime(0.35 * Math.random(), at);
      ng.gain.exponentialRampToValueAtTime(0.01, at + 0.05);
    }
    n.connect(hp).connect(ng).connect(g);
    n.start(t, Math.random());
    n.stop(t + dur);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.9, t + 0.4);
    g.gain.linearRampToValueAtTime(0.65, t + 3);
    g.gain.linearRampToValueAtTime(0, t + dur);
  }

  /** Steel on steel (crane into crane, a box onto a box). */
  clang(p: THREE.Vector3, big = 1): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 160 * big);
    const dur = 1.6;
    const g = this.voice(gain * 0.7, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    for (const [fr, a] of [[180 / big, 0.6], [433 / big, 0.35], [1021 / big, 0.2]] as [number, number][]) {
      const o = ac.createOscillator();
      o.type = 'triangle';
      o.frequency.value = fr;
      const og = ac.createGain();
      og.gain.setValueAtTime(a, t);
      og.gain.exponentialRampToValueAtTime(0.001, t + dur * (0.5 + a));
      o.connect(og).connect(g);
      o.start(t);
      o.stop(t + dur);
    }
    g.gain.setValueAtTime(1, t);
  }

  /** Deep landing thud. */
  thud(p: THREE.Vector3, k = 1): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 380);
    const dur = 1.4;
    const g = this.voice(gain * Math.min(1.3, k), pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(64, t);
    o.frequency.exponentialRampToValueAtTime(24, t + dur);
    o.connect(g);
    const n = this.noiseSrc(0.4);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 420;
    n.connect(lp).connect(g);
    g.gain.setValueAtTime(1, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.start(t);
    o.stop(t + dur);
    n.start(t, Math.random());
    n.stop(t + dur);
  }

  /** A container bursting open (tearing sheet metal). */
  burst(p: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 90);
    const dur = 0.6;
    const g = this.voice(gain * 0.8, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const n = this.noiseSrc(0.8);
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 1.5;
    f.frequency.setValueAtTime(900, t);
    f.frequency.exponentialRampToValueAtTime(220, t + dur);
    n.connect(f).connect(g);
    g.gain.setValueAtTime(1, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    n.start(t, Math.random());
    n.stop(t + dur);
  }

  /** A chorus of rubber-duck squeaks (n of them over ~1 s). */
  squeaks(p: THREE.Vector3, n = 6): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 60);
    const dur = 1.4;
    const g = this.voice(gain * 0.5, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t0 = ac.currentTime;
    for (let i = 0; i < n; i++) {
      const t = t0 + Math.random() * 1.0;
      const o = ac.createOscillator();
      o.type = 'square';
      const f0 = 900 + Math.random() * 700;
      o.frequency.setValueAtTime(f0, t);
      o.frequency.exponentialRampToValueAtTime(f0 * 1.6, t + 0.05);
      o.frequency.exponentialRampToValueAtTime(f0 * 0.9, t + 0.16);
      const og = ac.createGain();
      og.gain.setValueAtTime(0, t);
      og.gain.linearRampToValueAtTime(0.25, t + 0.02);
      og.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1600;
      o.connect(bp).connect(og).connect(g);
      o.start(t);
      o.stop(t + 0.2);
    }
    g.gain.setValueAtTime(1, t0);
  }
}
