import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { ARENAS } from './config';

/**
 * S06 · Arena sounds, a small procedural synth on the game's AudioContext (the private `ctx.audio.ac` the animal,
 * bird and weapon synths read; TODO(F11): the audio lane may take these over, the calls carry the same data):
 * the stadium crowd bed (two formant bands of noise, slow swells), goal / wave cheers, crowd screams, the referee's
 * whistle, floodlight zaps, cable snaps, a metal groan; the race pack's engine scream (one looped voice that follows
 * the nearest race car with a Doppler shift).
 */

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class ArenaSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private bed: { src: AudioBufferSourceNode; g: GainNode; f1: BiquadFilterNode; f2: BiquadFilterNode } | null = null;
  private engine: { osc: OscillatorNode; osc2: OscillatorNode; g: GainNode; lp: BiquadFilterNode } | null = null;
  private voices = 0;
  private bedLevel = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!ARENAS.sound) return false;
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
      this.bed = null;
      this.engine = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * ARENAS.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Distance gain + pan from the camera. */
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
    if (this.voices > 14 || gain < 0.004) return null;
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
    s.loopStart = Math.random();
    s.start(ac.currentTime, Math.random() * 1.5);
    s.stop(ac.currentTime + dur + 0.1);
    return s;
  }

  /** Per frame: the crowd bed level from the nearest stadium (distance m, panic 0..1, cheer 0..1). */
  updateBed(dist: number, panic: number, cheer: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.bed && dist < 2500) {
      const src = ac.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const f1 = ac.createBiquadFilter();
      f1.type = 'bandpass';
      f1.frequency.value = 650;
      f1.Q.value = 0.7;
      const f2 = ac.createBiquadFilter();
      f2.type = 'peaking';
      f2.frequency.value = 1900;
      f2.gain.value = 6;
      const g = ac.createGain();
      g.gain.value = 0;
      src.connect(f1).connect(f2).connect(g).connect(this.out!);
      src.start();
      this.bed = { src, g, f1, f2 };
    }
    const b = this.bed;
    if (!b) return;
    const k = 1 / (1 + (dist / 160) ** 2);
    const swell = 0.75 + 0.25 * Math.sin(ac.currentTime * 0.37) * Math.sin(ac.currentTime * 0.13);
    const want = Math.min(0.5, k * (0.16 * swell + 0.22 * cheer + 0.3 * panic));
    this.bedLevel += (want - this.bedLevel) * 0.08;
    b.g.gain.setTargetAtTime(this.bedLevel, ac.currentTime, 0.15);
    b.f1.frequency.setTargetAtTime(650 + 500 * panic + 300 * cheer, ac.currentTime, 0.3);
    if (dist > 3000 && this.bedLevel < 1e-3) {
      try {
        b.src.stop();
        b.g.disconnect();
      } catch {
        /* gone */
      }
      this.bed = null;
    }
  }

  /** A goal / the wave: a roar that swells and fades. */
  cheer(level: number, at: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 140);
    const dur = 2.5 + level * 3;
    const g = this.voice(gain * level * 0.9, pan, dur);
    if (!g) return;
    const s = this.noiseSrc(dur);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 0.9;
    const t = ac.currentTime;
    bp.frequency.setValueAtTime(500, t);
    bp.frequency.linearRampToValueAtTime(1300, t + 0.9);
    bp.frequency.linearRampToValueAtTime(900, t + dur);
    s.connect(bp).connect(g);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain * level * 0.9, t + 0.5);
    g.gain.setValueAtTime(gain * level * 0.9, t + dur * 0.45);
    g.gain.linearRampToValueAtTime(0, t + dur);
  }

  /** Thousands screaming (a stand hit, a crash). */
  scream(at: THREE.Vector3, level: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 120);
    const dur = 3.2;
    const g = this.voice(gain * level * 0.8, pan, dur);
    if (!g) return;
    const s = this.noiseSrc(dur);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 3;
    const t = ac.currentTime;
    bp.frequency.setValueAtTime(2300, t);
    bp.frequency.linearRampToValueAtTime(3100, t + 0.3);
    bp.frequency.linearRampToValueAtTime(2000, t + dur);
    const trem = ac.createGain();
    const lfo = ac.createOscillator();
    lfo.frequency.value = 7;
    const lg = ac.createGain();
    lg.gain.value = 0.35;
    lfo.connect(lg).connect(trem.gain);
    trem.gain.value = 0.65;
    lfo.start(t);
    lfo.stop(t + dur);
    s.connect(bp).connect(trem).connect(g);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain * level * 0.8, t + 0.08);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  }

  /** The referee: kickoff (one long), goal (two), full time (two short + long). */
  whistle(kind: 'kickoff' | 'goal' | 'fulltime', at: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 90);
    const blasts = kind === 'kickoff' ? [[0, 0.8]] : kind === 'goal' ? [[0, 0.25], [0.35, 0.5]] : [[0, 0.25], [0.35, 0.25], [0.7, 1.1]];
    const dur = 2;
    const g = this.voice(gain * 0.35, pan, dur);
    if (!g) return;
    const t = ac.currentTime;
    const o1 = ac.createOscillator(), o2 = ac.createOscillator();
    o1.frequency.value = 2850;
    o2.frequency.value = 2930;
    const trem = ac.createGain();
    const lfo = ac.createOscillator();
    lfo.frequency.value = 32;
    const lg = ac.createGain();
    lg.gain.value = 0.4;
    lfo.connect(lg).connect(trem.gain);
    trem.gain.value = 0.6;
    o1.connect(trem);
    o2.connect(trem);
    trem.connect(g);
    for (const o of [o1, o2, lfo]) {
      o.start(t);
      o.stop(t + dur);
    }
    g.gain.setValueAtTime(0, t);
    for (const [a, l] of blasts) {
      g.gain.setValueAtTime(0, t + a);
      g.gain.linearRampToValueAtTime(gain * 0.35, t + a + 0.03);
      g.gain.setValueAtTime(gain * 0.35, t + a + l);
      g.gain.linearRampToValueAtTime(0, t + a + l + 0.05);
    }
  }

  /** A floodlight head shorting out. */
  zap(at: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 160);
    const dur = 0.9;
    const g = this.voice(gain * 0.7, pan, dur);
    if (!g) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'square';
    o.frequency.setValueAtTime(120, t);
    o.frequency.exponentialRampToValueAtTime(40, t + dur);
    const s = this.noiseSrc(dur);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 2500;
    const og = ac.createGain();
    og.gain.value = 0.25;
    o.connect(og).connect(g);
    s.connect(hp).connect(g);
    o.start(t);
    o.stop(t + dur);
    g.gain.setValueAtTime(gain * 0.7, t);
    for (let k = 1; k < 6; k++) g.gain.setValueAtTime(k % 2 ? gain * 0.15 : gain * 0.7, t + k * 0.07);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  }

  /** A steel cable snapping: a crack and a falling twang. */
  snap(at: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 200);
    const dur = 1.4;
    const g = this.voice(gain, pan, dur);
    if (!g) return;
    const t = ac.currentTime;
    const s = this.noiseSrc(0.12);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 1800;
    const cg = ac.createGain();
    cg.gain.setValueAtTime(1, t);
    cg.gain.exponentialRampToValueAtTime(0.001, t + 0.12);
    s.connect(hp).connect(cg).connect(g);
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(520, t);
    o.frequency.exponentialRampToValueAtTime(70, t + dur);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 1400;
    const og = ac.createGain();
    og.gain.setValueAtTime(0.45, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(lp).connect(og).connect(g);
    o.start(t);
    o.stop(t + dur);
    g.gain.value = gain;
  }

  /** A big steel thing giving way (the scoreboard starts to fall). */
  groan(at: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const { gain, pan } = this.place(at, 220);
    const dur = 2.2;
    const g = this.voice(gain * 0.9, pan, dur);
    if (!g) return;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(62, t);
    o.frequency.linearRampToValueAtTime(38, t + dur);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 180;
    bp.Q.value = 4;
    o.connect(bp).connect(g);
    o.start(t);
    o.stop(t + dur);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(gain * 0.9, t + 0.3);
    g.gain.linearRampToValueAtTime(0, t + dur);
  }

  /**
   * The race pack: one engine voice following the nearest race car (LOCAL position, speed m/s, closing speed m/s:
   * > 0 = coming at you). dist = Infinity → silent.
   */
  updateEngine(dist: number, speed: number, closing: number, pan: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.engine && dist < 900) {
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      const osc2 = ac.createOscillator();
      osc2.type = 'square';
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 2400;
      const g = ac.createGain();
      g.gain.value = 0;
      const g2 = ac.createGain();
      g2.gain.value = 0.3;
      osc.connect(lp);
      osc2.connect(g2).connect(lp);
      lp.connect(g).connect(this.out!);
      osc.start();
      osc2.start();
      this.engine = { osc, osc2, g, lp };
    }
    const e = this.engine;
    if (!e) return;
    const t = ac.currentTime;
    const dop = 343 / Math.max(60, 343 - THREE.MathUtils.clamp(closing, -200, 200));
    const f = (110 + speed * 6.2) * dop;
    e.osc.frequency.setTargetAtTime(f, t, 0.05);
    e.osc2.frequency.setTargetAtTime(f * 0.5, t, 0.05);
    const k = dist < 1e6 ? 60 / (60 + dist) : 0;
    e.g.gain.setTargetAtTime(Math.min(0.32, k * 0.42), t, 0.08);
    void pan;
    if (dist > 1500) {
      try {
        e.osc.stop();
        e.osc2.stop();
        e.g.disconnect();
      } catch {
        /* gone */
      }
      this.engine = null;
    }
  }

  dispose(): void {
    try {
      this.bed?.src.stop();
      this.bed?.g.disconnect();
      this.engine?.osc.stop();
      this.engine?.osc2.stop();
      this.engine?.g.disconnect();
      this.out?.disconnect();
    } catch {
      /* gone */
    }
    this.bed = null;
    this.engine = null;
    this.ac = null;
  }
}
