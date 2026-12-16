import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { ACFG } from './config';

/**
 * Airstrike sounds: a tiny procedural synth on the game's AudioContext (the same private `ctx.audio.ac` X01's weapon
 * synth reads). The INCOMING WHISTLE (a falling-pitch shriek that grows as the shell comes down, positioned at its
 * impact point) and the DISTANT BATTERY (low rolling booms from beyond the horizon when a barrage is called).
 * The blasts themselves are F01's (fx.blast plays the tiered boom). TODO(F11): the audio lane may take these over.
 */
const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class StrikeSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!ACFG.sound) return false;
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 1.2);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * ACFG.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Distance gain + pan of a LOCAL point from the camera. */
  private place(pos: THREE.Vector3, ref: number): { gain: number; pan: number } {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(pos).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.75 : 0;
    return { gain: ref / (ref + dist), pan };
  }

  /** A voice: gain → panner → out, released after `dur` s. Null when too many are playing. */
  private voice(gain: number, pan: number, dur: number): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 14) return null;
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
    }, (dur + 0.15) * 1000);
    return g;
  }

  /** The incoming shriek of a shell that lands at `at` (LOCAL) in `dur` seconds. */
  whistle(at: THREE.Vector3, dur: number): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(at, 150);
    if (gain < 0.04) return;
    const ac = this.ac!;
    const t = ac.currentTime + 0.01;
    const end = t + Math.max(0.3, dur - 0.04);
    const g = this.voice(gain * 0.5, pan, dur + 0.1);
    if (!g) return;
    const f0 = 1500 + Math.random() * 350;
    for (let k = 0; k < 2; k++) {
      const o = ac.createOscillator();
      o.type = k ? 'triangle' : 'sine';
      o.frequency.setValueAtTime(f0 + k * 9, t);
      o.frequency.exponentialRampToValueAtTime(380 + k * 6, end);
      const og = ac.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(k ? 0.16 : 0.42, t + (end - t) * 0.75);
      og.gain.setValueAtTime(k ? 0.16 : 0.42, end - 0.03);
      og.gain.exponentialRampToValueAtTime(0.0001, end);
      o.connect(og);
      og.connect(g);
      o.start(t);
      o.stop(end + 0.02);
    }
    // the air tearing: band-passed noise rising under the tone
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 1.4;
    f.frequency.setValueAtTime(2600, t);
    f.frequency.exponentialRampToValueAtTime(700, end);
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(0.3, end - 0.02);
    ng.gain.exponentialRampToValueAtTime(0.0001, end);
    src.connect(f);
    f.connect(ng);
    ng.connect(g);
    src.start(t, Math.random() * 0.2, end - t + 0.05);
  }

  /** The guns firing far away: `n` low rolling booms (≤ 4) a moment apart. */
  battery(n: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const k = Math.max(1, Math.min(4, n));
    for (let i = 0; i < k; i++) {
      const t = ac.currentTime + 0.05 + i * 0.32 + Math.random() * 0.12;
      const g = this.voice(0.55, (Math.random() - 0.5) * 0.6, t - ac.currentTime + 1.4);
      if (!g) return;
      const src = ac.createBufferSource();
      src.buffer = this.noise;
      const f = ac.createBiquadFilter();
      f.type = 'lowpass';
      f.Q.value = 0.8;
      f.frequency.setValueAtTime(180, t);
      f.frequency.exponentialRampToValueAtTime(45, t + 1.2);
      const ng = ac.createGain();
      ng.gain.setValueAtTime(0.0001, t);
      ng.gain.exponentialRampToValueAtTime(0.9, t + 0.03);
      ng.gain.exponentialRampToValueAtTime(0.0001, t + 1.2);
      src.connect(f);
      f.connect(ng);
      ng.connect(g);
      src.start(t, Math.random() * 0.3, 1.25);
      const o = ac.createOscillator();
      o.frequency.setValueAtTime(62, t);
      o.frequency.exponentialRampToValueAtTime(28, t + 0.9);
      const og = ac.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(0.7, t + 0.01);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 0.9);
      o.connect(og);
      og.connect(g);
      o.start(t);
      o.stop(t + 0.95);
    }
  }

  /** A noise burst through a filter: the building block of cracks, rumbles and whooshes. */
  private noiseHit(g: GainNode, t: number, dur: number, type: BiquadFilterType, f0: number, f1: number, peak: number, attack = 0.005): void {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = 0.9;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(peak, t + attack);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(ng);
    ng.connect(g);
    // longer than the noise buffer: it loops
    src.loop = dur > 1.1;
    src.start(t, Math.random() * 0.2);
    src.stop(t + dur + 0.05);
  }

  /** The designator: a short two-tone beep (confirm) or a click (strike type). */
  beep(confirm: boolean): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const t = ac.currentTime + 0.01;
    const g = this.voice(0.22, 0, 0.4);
    if (!g) return;
    const n = confirm ? 2 : 1;
    for (let k = 0; k < n; k++) {
      const o = ac.createOscillator();
      o.type = 'square';
      o.frequency.value = confirm ? (k ? 1760 : 1320) : 2200;
      const og = ac.createGain();
      const t0 = t + k * 0.11;
      og.gain.setValueAtTime(0.0001, t0);
      og.gain.exponentialRampToValueAtTime(0.35, t0 + 0.005);
      og.gain.exponentialRampToValueAtTime(0.0001, t0 + (confirm ? 0.09 : 0.03));
      o.connect(og);
      og.connect(g);
      o.start(t0);
      o.stop(t0 + 0.12);
    }
  }

  /** The Sky Lance: a falling scream for `dur` s, the sonic crack `crackS` before the end. `at` = the mark (LOCAL). */
  lance(at: THREE.Vector3, dur: number, crackS: number): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(at, 600);
    const ac = this.ac!;
    const t = ac.currentTime + 0.01;
    const end = t + Math.max(0.5, dur);
    const g = this.voice(Math.max(0.25, gain), pan, dur + 0.6);
    if (!g) return;
    // the scream: two detuned saws falling from a whistle to a roar
    for (let k = 0; k < 2; k++) {
      const o = ac.createOscillator();
      o.type = k ? 'sawtooth' : 'triangle';
      o.frequency.setValueAtTime(3400 + k * 37, t);
      o.frequency.exponentialRampToValueAtTime(220 + k * 9, end);
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(5200, t);
      lp.frequency.exponentialRampToValueAtTime(900, end);
      const og = ac.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(k ? 0.12 : 0.22, end - 0.05);
      og.gain.exponentialRampToValueAtTime(0.0001, end + 0.04);
      o.connect(lp);
      lp.connect(og);
      og.connect(g);
      o.start(t);
      o.stop(end + 0.06);
    }
    // the air tearing underneath, rising to the end
    this.noiseHit(g, t, dur, 'bandpass', 4000, 500, 0.32, dur * 0.85);
    // the crack: a sharp N-wave just before it touches down
    const tc = end - crackS;
    this.noiseHit(g, tc, 0.18, 'highpass', 2600, 900, 1.2, 0.002);
    const o = ac.createOscillator();
    o.frequency.setValueAtTime(120, tc);
    o.frequency.exponentialRampToValueAtTime(40, tc + 0.25);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, tc);
    og.gain.exponentialRampToValueAtTime(0.9, tc + 0.004);
    og.gain.exponentialRampToValueAtTime(0.0001, tc + 0.3);
    o.connect(og);
    og.connect(g);
    o.start(tc);
    o.stop(tc + 0.32);
  }

  /** The ground heaving: a deep groan under the dome (s). */
  rumble(at: THREE.Vector3, dur: number): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(at, 500);
    const ac = this.ac!;
    const t = ac.currentTime + 0.01;
    const g = this.voice(Math.max(0.2, gain), pan, dur + 0.4);
    if (!g) return;
    this.noiseHit(g, t, dur + 0.3, 'lowpass', 140, 60, 1.1, dur * 0.8);
    const o = ac.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(34, t);
    o.frequency.linearRampToValueAtTime(52, t + dur);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 160;
    const og = ac.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.5, t + dur * 0.9);
    og.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.25);
    o.connect(lp);
    lp.connect(og);
    og.connect(g);
    o.start(t);
    o.stop(t + dur + 0.3);
  }

  /** A jet / missile passing: a doppler whoosh peaking in `delay` s, `dist` m from the camera at the closest point. */
  pass(delay: number, dist: number, heavy: boolean): void {
    if (!this.ready()) return;
    const gain = 220 / (220 + dist);
    if (gain < 0.05) return;
    const ac = this.ac!;
    const peak = ac.currentTime + Math.max(0.05, delay);
    const t = Math.max(ac.currentTime + 0.01, peak - 2.2);
    const end = peak + 2.4;
    const g = this.voice(gain * (heavy ? 0.9 : 0.6), (Math.random() - 0.5) * 0.8, end - ac.currentTime + 0.2);
    if (!g) return;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    src.loop = true;
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 0.7;
    f.frequency.setValueAtTime(heavy ? 700 : 1300, t);
    f.frequency.exponentialRampToValueAtTime(heavy ? 1600 : 2600, peak);
    f.frequency.exponentialRampToValueAtTime(heavy ? 260 : 520, end);
    const ng = ac.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(heavy ? 1 : 0.8, peak);
    ng.gain.exponentialRampToValueAtTime(0.0001, end);
    src.connect(f);
    f.connect(ng);
    ng.connect(g);
    src.start(t);
    src.stop(end + 0.05);
    if (heavy) {
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.setValueAtTime(95, t);
      o.frequency.exponentialRampToValueAtTime(140, peak);
      o.frequency.exponentialRampToValueAtTime(60, end);
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.value = 400;
      const og = ac.createGain();
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(0.35, peak);
      og.gain.exponentialRampToValueAtTime(0.0001, end);
      o.connect(lp);
      lp.connect(og);
      og.connect(g);
      o.start(t);
      o.stop(end + 0.05);
    }
  }

  // ── the cruise missiles' turbojet: one continuous voice, its level follows the nearest missile ──
  private eng: { g: GainNode; f: BiquadFilterNode; src: AudioBufferSourceNode; o: OscillatorNode } | null = null;

  /** Per frame: `dist` = the nearest cruise missile to the camera (m), Infinity = none (the voice stops). */
  engine(dist: number): void {
    if (!Number.isFinite(dist) || dist > 1500) {
      this.stopEngine();
      return;
    }
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.eng) {
      const g = ac.createGain();
      g.gain.value = 0;
      g.connect(this.out!);
      const src = ac.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.Q.value = 1.2;
      f.frequency.value = 1400;
      src.connect(f);
      f.connect(g);
      const o = ac.createOscillator();
      o.type = 'sawtooth';
      o.frequency.value = 210;
      const og = ac.createGain();
      og.gain.value = 0.18;
      o.connect(og);
      og.connect(g);
      src.start();
      o.start();
      this.eng = { g, f, src, o };
    }
    const k = 90 / (90 + dist);
    this.eng.g.gain.setTargetAtTime(k * 0.9, ac.currentTime, 0.08);
    this.eng.f.frequency.setTargetAtTime(900 + 1600 * k, ac.currentTime, 0.1);
  }

  private stopEngine(): void {
    const e = this.eng;
    if (!e) return;
    this.eng = null;
    try {
      e.src.stop();
      e.o.stop();
      e.g.disconnect();
    } catch {
      /* gone */
    }
  }

  dispose(): void {
    this.stopEngine();
    try {
      this.out?.disconnect();
    } catch {
      /* gone */
    }
    this.out = null;
    this.ac = null;
  }
}
