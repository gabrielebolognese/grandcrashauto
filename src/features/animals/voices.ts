import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { ANIMALS } from './config';
import type { SpeciesDef } from './species';

/**
 * C05 · animal voices: a small procedural synth on the game's AudioContext (the private `ctx.audio.ac` the bird,
 * weapon and airstrike synths read). Moo (formant-filtered saw with a pitch drop), oink (grunt bursts), baa (bleating
 * vibrato), neigh (whinny sweep + snort), bleat, bellow, cluck; body thuds; a looping hoof RUMBLE whose level follows
 * the stampedes near the camera. TODO(F11): the audio lane may take these over (`animals.*` events carry the same).
 */
type Voice = SpeciesDef['voice'];
const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class AnimalVoices {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;
  private rumbleSrc: AudioBufferSourceNode | null = null;
  private rumbleGain: GainNode | null = null;
  private rumbleLfo: OscillatorNode | null = null;
  private lastCall = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!ANIMALS.sound) return false;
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
      this.rumbleSrc = null;
      this.rumbleGain = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * ANIMALS.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  private place(x: number, y: number, z: number, ref: number): { gain: number; pan: number } {
    const cam = this.ctx.engine.camera;
    const d = _v.set(x, y, z).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    return { gain: ref / (ref + dist), pan };
  }

  private voice(gain: number, pan: number, dur: number): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 12) return null;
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
    }, (dur + 0.3) * 1000);
    return g;
  }

  /** A saw through two formants with a pitch curve [t, f] and an amplitude envelope. */
  private tone(g: GainNode, t0: number, curve: [number, number][], dur: number, f1: number, f2: number, vib = 0, vibHz = 6, type: OscillatorType = 'sawtooth', amp = 1): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(curve[0][1], t0);
    for (let k = 1; k < curve.length; k++) o.frequency.exponentialRampToValueAtTime(Math.max(20, curve[k][1]), t0 + curve[k][0] * dur);
    if (vib > 0) {
      const l = ac.createOscillator();
      l.frequency.value = vibHz;
      const lg = ac.createGain();
      lg.gain.value = vib;
      l.connect(lg);
      lg.connect(o.frequency);
      l.start(t0);
      l.stop(t0 + dur + 0.05);
    }
    const b1 = ac.createBiquadFilter();
    b1.type = 'bandpass';
    b1.frequency.value = f1;
    b1.Q.value = 3;
    const b2 = ac.createBiquadFilter();
    b2.type = 'bandpass';
    b2.frequency.value = f2;
    b2.Q.value = 4;
    const mix = ac.createGain();
    mix.gain.value = 0;
    mix.gain.setValueAtTime(0, t0);
    mix.gain.linearRampToValueAtTime(amp, t0 + Math.min(0.12, dur * 0.2));
    mix.gain.setValueAtTime(amp, t0 + dur * 0.7);
    mix.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    o.connect(b1);
    o.connect(b2);
    b1.connect(mix);
    b2.connect(mix);
    mix.connect(g);
    o.start(t0);
    o.stop(t0 + dur + 0.05);
  }

  private noiseBurst(g: GainNode, t0: number, dur: number, f: number, q: number, amp: number, type: BiquadFilterType = 'bandpass'): void {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const bf = ac.createBiquadFilter();
    bf.type = type;
    bf.frequency.value = f;
    bf.Q.value = q;
    const e = ac.createGain();
    e.gain.setValueAtTime(amp, t0);
    e.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    src.connect(bf);
    bf.connect(e);
    e.connect(g);
    src.start(t0, Math.random() * 1.5);
    src.stop(t0 + dur + 0.02);
  }

  /** One call of a species at (x, y, z). scale > 1 = a bigger animal (lower), panic = higher and shorter. */
  call(v: Voice, x: number, y: number, z: number, scale = 1, panic = false, long = false, delay = 0): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(x, y, z, v === 'cluck' ? 18 : 45);
    if (gain < 0.04) return;
    const ac = this.ac!;
    const t0 = ac.currentTime + 0.01 + delay;
    const k = (1 / Math.max(0.7, scale)) * (0.92 + Math.random() * 0.16) * (panic ? 1.25 : 1);
    const L = long ? 1.7 : 1;
    switch (v) {
      case 'moo': {
        const dur = (panic ? 0.9 : 1.3 + Math.random() * 0.5) * L;
        const g = this.voice(gain * 0.55, pan, dur);
        if (!g) return;
        const f = 105 * k;
        this.tone(g, t0, long ? [[0, f * 1.5], [0.25, f * 1.8], [1, f * 0.72]] : [[0, f * 0.9], [0.3, f * 1.3], [1, f * 0.85]], dur, 480, 1050, 3, 5);
        break;
      }
      case 'bellow': {
        const dur = (1.2 + Math.random() * 0.4) * L;
        const g = this.voice(gain * 0.6, pan, dur);
        if (!g) return;
        const f = 72 * k;
        this.tone(g, t0, [[0, f], [0.4, f * 1.2], [1, f * 0.8]], dur, 320, 700, 4, 4);
        break;
      }
      case 'oink': {
        const n = panic ? 5 : 2 + Math.floor(Math.random() * 3);
        const g = this.voice(gain * 0.5, pan, n * 0.2 + 0.2);
        if (!g) return;
        for (let i = 0; i < n; i++) {
          const t = t0 + i * (panic ? 0.13 : 0.19);
          const f = (panic ? 260 : 170) * k;
          this.tone(g, t, [[0, f], [1, f * (panic ? 1.6 : 0.8)]], panic ? 0.11 : 0.14, 750, 1500, 0, 6, 'sawtooth', 0.8);
          this.noiseBurst(g, t, 0.1, 900, 2, 0.25);
        }
        break;
      }
      case 'baa': {
        const dur = (0.65 + Math.random() * 0.3) * L;
        const g = this.voice(gain * 0.45, pan, dur);
        if (!g) return;
        const f = 300 * k;
        this.tone(g, t0, [[0, f * 1.1], [1, f * 0.95]], dur, 900, 2400, f * 0.08, 8);
        break;
      }
      case 'bleat': {
        const dur = 0.35 * L;
        const g = this.voice(gain * 0.4, pan, dur);
        if (!g) return;
        const f = 620 * k;
        this.tone(g, t0, [[0, f * 1.2], [1, f * 0.8]], dur, 1300, 2800, f * 0.05, 10);
        break;
      }
      case 'neigh': {
        const dur = (1.1 + Math.random() * 0.3) * L;
        const g = this.voice(gain * 0.5, pan, dur + 0.3);
        if (!g) return;
        const f = 420 * k;
        this.tone(g, t0, [[0, f], [0.18, f * 2.1], [0.6, f * 1.4], [1, f * 0.6]], dur, 1100, 2600, f * 0.12, 11);
        this.noiseBurst(g, t0 + dur, 0.25, 600, 0.8, 0.5);
        break;
      }
      case 'cluck': {
        const n = panic ? 4 : 2 + Math.floor(Math.random() * 2);
        const g = this.voice(gain * 0.35, pan, n * 0.15 + 0.6);
        if (!g) return;
        for (let i = 0; i < n; i++) {
          const t = t0 + i * 0.13;
          const f = (520 + Math.random() * 120) * k;
          this.tone(g, t, [[0, f], [1, f * 0.85]], 0.07, 900, 1800, 0, 6, 'triangle', 0.9);
        }
        if (panic) this.tone(g, t0 + n * 0.13, [[0, 700 * k], [0.4, 1100 * k], [1, 500 * k]], 0.45, 1200, 2200, 30, 14, 'sawtooth', 0.8);
        break;
      }
      default:
        break;
    }
  }

  /** A few animals of the herd calling over each other. */
  chorus(v: Voice, x: number, y: number, z: number, n: number): void {
    const now = performance.now();
    if (now - this.lastCall < 250) return;
    this.lastCall = now;
    for (let i = 0; i < n; i++) this.call(v, x + (Math.random() - 0.5) * 8, y, z + (Math.random() - 0.5) * 8, 0.9 + Math.random() * 0.3, true, false, i * (0.12 + Math.random() * 0.25));
  }

  /** Launched: a long panicked call (a cow mooing all the way through its cartwheels). */
  launch(v: Voice, x: number, y: number, z: number, speed: number): void {
    if (speed < 5) return;
    this.call(v, x, y, z, 1, true, speed > 12);
  }

  /** A body slamming into the ground. */
  thud(x: number, y: number, z: number, k: number): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(x, y, z, 50);
    if (gain < 0.04) return;
    const g = this.voice(gain * (0.4 + 0.6 * k), pan, 0.5);
    if (!g) return;
    const ac = this.ac!, t0 = ac.currentTime + 0.01;
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(95, t0);
    o.frequency.exponentialRampToValueAtTime(38, t0 + 0.22);
    const e = ac.createGain();
    e.gain.setValueAtTime(1, t0);
    e.gain.exponentialRampToValueAtTime(0.001, t0 + 0.35);
    o.connect(e);
    e.connect(g);
    o.start(t0);
    o.stop(t0 + 0.4);
    this.noiseBurst(g, t0, 0.2, 500, 0.7, 0.6, 'lowpass');
  }

  /** Hoof rumble loop (0..1): stampedes near the camera. */
  rumble(level: number): void {
    if (level < 0.005 && !this.rumbleGain) return;
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.rumbleGain) {
      const src = ac.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 140;
      lp.Q.value = 1.2;
      const am = ac.createGain();
      am.gain.value = 0.6;
      const lfo = ac.createOscillator();
      lfo.frequency.value = 7.5;
      const lg = ac.createGain();
      lg.gain.value = 0.4;
      lfo.connect(lg);
      lg.connect(am.gain);
      const g = ac.createGain();
      g.gain.value = 0;
      src.connect(lp);
      lp.connect(am);
      am.connect(g);
      g.connect(this.out!);
      src.start();
      lfo.start();
      this.rumbleSrc = src;
      this.rumbleGain = g;
      this.rumbleLfo = lfo;
    }
    this.rumbleGain.gain.setTargetAtTime(Math.min(1.6, level * 1.8), ac.currentTime, 0.15);
    if (this.rumbleLfo) this.rumbleLfo.frequency.setTargetAtTime(6 + level * 4, ac.currentTime, 0.3);
  }

  dispose(): void {
    try {
      this.rumbleSrc?.stop();
      this.rumbleLfo?.stop();
      this.rumbleGain?.disconnect();
    } catch {
      /* gone */
    }
    this.rumbleSrc = null;
    this.rumbleGain = null;
    this.rumbleLfo = null;
  }
}
