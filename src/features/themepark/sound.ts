import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { PARK } from './config';

/**
 * S10 · Park sounds, a small procedural synth on the game's AudioContext (the private `ctx.audio.ac` the arena / animal
 * synths read; TODO(F11): the audio lane may take these over, the calls carry the same data): riders screaming, metal
 * groans and crashes, the deflating balloon's squeal, a tether snap, a rubbery flop, the carousel's calliope tune.
 */

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();
/** Calliope melody (semitones from A4), one note per 0.18 s. */
const TUNE = [0, 4, 7, 12, 7, 4, 0, 4, 5, 9, 12, 9, 5, 2, 7, 11, 14, 11, 7, 4, 0, 4, 7, 12];

export class ParkSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;
  private tuneT = 0;
  private tuneUntil = 0;
  private tuneAt = new THREE.Vector3();
  private tuneFast = false;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!PARK.sound) return false;
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 2);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * PARK.volume;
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
    }, (dur + 0.4) * 1000);
    return g;
  }

  private noiseSrc(dur: number): AudioBufferSourceNode {
    const ac = this.ac!;
    const s = ac.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    s.start(ac.currentTime, Math.random() * 1.5);
    s.stop(ac.currentTime + dur + 0.1);
    return s;
  }

  /** A train-load of riders screaming (formant noise with a fast tremolo). */
  scream(at: THREE.Vector3, level: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 60);
    const dur = 2.6;
    const g = this.voice(gain * level * 0.7, pan, dur);
    if (!g) return;
    const t = ac.currentTime;
    const s = this.noiseSrc(dur);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 5;
    bp.frequency.setValueAtTime(2600, t);
    bp.frequency.linearRampToValueAtTime(3400, t + 0.25);
    bp.frequency.linearRampToValueAtTime(2200, t + dur);
    const trem = ac.createGain();
    trem.gain.value = 0.6;
    const lfo = ac.createOscillator();
    lfo.frequency.value = 9;
    const lg = ac.createGain();
    lg.gain.value = 0.4;
    lfo.connect(lg).connect(trem.gain);
    lfo.start(t);
    lfo.stop(t + dur);
    s.connect(bp).connect(trem).connect(g);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain * level * 0.7, t + 0.1);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  }

  /** Steel: a groan + clang (track pieces, the wheel, the tower). */
  metal(at: THREE.Vector3, level: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 90);
    const dur = 1.6;
    const g = this.voice(gain * level * 0.8, pan, dur);
    if (!g) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(140 + Math.random() * 60, t);
    o.frequency.exponentialRampToValueAtTime(48, t + dur);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 900;
    const s = this.noiseSrc(0.4);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1800;
    bp.Q.value = 2;
    o.connect(lp).connect(g);
    s.connect(bp).connect(g);
    o.start(t);
    o.stop(t + dur);
    g.gain.setValueAtTime(gain * level * 0.8, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  }

  /** The deflating balloon: a rubbery squeal sweeping down with a wild vibrato. */
  squeal(at: THREE.Vector3, dur: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 160);
    const g = this.voice(gain * 0.5, pan, dur);
    if (!g) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(980, t);
    o.frequency.exponentialRampToValueAtTime(180, t + dur);
    const vib = ac.createOscillator();
    vib.frequency.setValueAtTime(14, t);
    vib.frequency.linearRampToValueAtTime(5, t + dur);
    const vg = ac.createGain();
    vg.gain.value = 70;
    vib.connect(vg).connect(o.frequency);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1100;
    bp.Q.value = 1.2;
    o.connect(bp).connect(g);
    o.start(t);
    o.stop(t + dur);
    vib.start(t);
    vib.stop(t + dur);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain * 0.5, t + 0.05);
    g.gain.setValueAtTime(gain * 0.5, t + dur * 0.8);
    g.gain.linearRampToValueAtTime(0, t + dur);
  }

  /** A tether parting. */
  snap(at: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 80);
    const g = this.voice(gain * 0.6, pan, 0.4);
    if (!g) return;
    const t = ac.currentTime;
    const s = this.noiseSrc(0.3);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2500;
    s.connect(hp).connect(g);
    g.gain.setValueAtTime(gain * 0.6, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
  }

  /** A huge wet rubbery flop. */
  flop(at: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 100);
    const g = this.voice(gain * 0.8, pan, 0.8);
    if (!g) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(120, t);
    o.frequency.exponentialRampToValueAtTime(35, t + 0.6);
    o.connect(g);
    o.start(t);
    o.stop(t + 0.7);
    g.gain.setValueAtTime(gain * 0.8, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.7);
  }

  /** The carousel's calliope: plays for a while near the carousel (fast + detuned when it goes mad). */
  calliope(at: THREE.Vector3, mad: boolean): void {
    this.tuneAt.copy(at);
    this.tuneUntil = performance.now() + (mad ? 14000 : 9000);
    this.tuneFast = mad;
  }

  /** Per frame (real seconds). */
  update(dt: number): void {
    if (performance.now() > this.tuneUntil) return;
    this.tuneT -= dt;
    if (this.tuneT > 0) return;
    this.tuneT = this.tuneFast ? 0.09 : 0.18;
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(this.tuneAt, 50);
    const g = this.voice(gain * 0.22, pan, 0.25);
    if (!g) return;
    const t = ac.currentTime;
    const n = TUNE[Math.floor(t / this.tuneT) % TUNE.length];
    const o = ac.createOscillator();
    o.type = 'square';
    o.frequency.value = 440 * Math.pow(2, n / 12) * (this.tuneFast ? 1 + (Math.random() - 0.5) * 0.06 : 1);
    o.connect(g);
    o.start(t);
    o.stop(t + 0.2);
    g.gain.setValueAtTime(gain * 0.22, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
  }

  dispose(): void {
    try {
      this.out?.disconnect();
    } catch {
      /* gone */
    }
    this.out = null;
    this.ac = null;
  }
}
