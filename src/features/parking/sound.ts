import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { PARKING } from './config';
import type { Deck } from './Deck';

/**
 * T5-N02 · parking sounds: a tiny procedural synth on the game's AudioContext (like the ports / V04 synths;
 * TODO(F11): the audio lane may take these over): car-alarm whoops (6 voices, spatial), the elevator ding, a car
 * crunch (metal + glass), a snapping cable rail.
 */

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();
const _w = new THREE.Vector3();

export class ParkSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;
  alarms = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!PARKING.sound) return false;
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
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * PARKING.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  private place(p: THREE.Vector3, ref: number): { gain: number; pan: number } {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(p).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    return { gain: ref / (ref + dist), pan };
  }

  private voice(gain: number, pan: number, dur: number, alarm = false): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 14 || gain < 0.004) return null;
    if (alarm && this.alarms >= PARKING.alarm.voices) return null;
    this.voices++;
    if (alarm) this.alarms++;
    const g = ac.createGain();
    g.gain.value = 0;
    const p = ac.createStereoPanner();
    p.pan.value = pan;
    g.connect(p).connect(this.out!);
    setTimeout(() => {
      this.voices--;
      if (alarm) this.alarms--;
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

  /** One car alarm (4 patterns: whoop sweep, two-tone, fast chirp, siren), ~2–3 s. */
  alarm(p: THREE.Vector3, pattern: number): void {
    if (!this.ready()) return;
    // T0 hook (Z13): a film take without --alarms leaves the car-alarm sound out (the wave's lights stay)
    if (this.ctx.audio.carAlarmSound?.() === false) return;
    const { gain, pan } = this.place(p, 70);
    const dur = 2.2 + (pattern % 2) * 0.8;
    const g = this.voice(gain * PARKING.alarm.volume, pan, dur, true);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const o = ac.createOscillator();
    o.type = pattern === 2 ? 'square' : 'sawtooth';
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = 1500;
    bp.Q.value = 0.9;
    const base = 700 + (pattern * 97) % 260;
    if (pattern === 0) {
      for (let at = t, i = 0; at < t + dur; at += 0.42, i++) {
        o.frequency.setValueAtTime(base, at);
        o.frequency.exponentialRampToValueAtTime(base * 2.1, at + 0.38);
      }
    } else if (pattern === 1) {
      for (let at = t, i = 0; at < t + dur; at += 0.3, i++) o.frequency.setValueAtTime(i % 2 ? base * 1.45 : base, at);
    } else if (pattern === 2) {
      for (let at = t, i = 0; at < t + dur; at += 0.12, i++) o.frequency.setValueAtTime(i % 2 ? base * 1.9 : base * 1.2, at);
    } else {
      o.frequency.setValueAtTime(base, t);
      for (let at = t; at < t + dur; at += 1.1) {
        o.frequency.linearRampToValueAtTime(base * 1.8, at + 0.55);
        o.frequency.linearRampToValueAtTime(base, at + 1.1);
      }
    }
    o.connect(bp).connect(g);
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.5, t + 0.03);
    g.gain.setValueAtTime(0.5, t + dur - 0.08);
    g.gain.linearRampToValueAtTime(0, t + dur);
    o.start(t);
    o.stop(t + dur);
  }

  /** Elevator arrival ding (two soft bells). */
  ding(deck: Deck, y: number): void {
    if (!this.ready()) return;
    _w.set(0, y + 2, 0).add(deck.root.position);
    const { gain, pan } = this.place(_w, 30);
    const dur = 1.8;
    const g = this.voice(gain * 0.5, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    for (const [f, at] of [[1318, 0], [988, 0.32]] as [number, number][]) {
      const o = ac.createOscillator();
      o.type = 'sine';
      o.frequency.value = f;
      const og = ac.createGain();
      og.gain.setValueAtTime(0, t + at);
      og.gain.linearRampToValueAtTime(0.5, t + at + 0.01);
      og.gain.exponentialRampToValueAtTime(0.001, t + at + 1.2);
      o.connect(og).connect(g);
      o.start(t + at);
      o.stop(t + at + 1.3);
    }
    g.gain.setValueAtTime(1, t);
  }

  /** A car landing: crumpled metal + glass (k 0..1). */
  crunch(p: THREE.Vector3, k: number): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 90);
    const dur = 0.9;
    const g = this.voice(gain * (0.4 + 0.6 * k), pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const n = this.noiseSrc(0.55 + Math.random() * 0.3);
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(1800, t);
    lp.frequency.exponentialRampToValueAtTime(240, t + 0.5);
    n.connect(lp).connect(g);
    const gl = this.noiseSrc(2.6);
    const hp = ac.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 4200;
    const gg = ac.createGain();
    gg.gain.setValueAtTime(0, t + 0.03);
    gg.gain.linearRampToValueAtTime(0.4 * k, t + 0.05);
    gg.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
    gl.connect(hp).connect(gg).connect(g);
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(90, t);
    o.frequency.exponentialRampToValueAtTime(40, t + 0.4);
    const og = ac.createGain();
    og.gain.setValueAtTime(0.8, t);
    og.gain.exponentialRampToValueAtTime(0.001, t + 0.5);
    o.connect(og).connect(g);
    g.gain.setValueAtTime(1, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    n.start(t, Math.random());
    n.stop(t + dur);
    gl.start(t, Math.random());
    gl.stop(t + dur);
    o.start(t);
    o.stop(t + dur);
  }

  /** A cable rail snapping (twang + ping). */
  snap(p: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(p, 50);
    const dur = 1.0;
    const g = this.voice(gain * 0.7, pan, dur);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    for (const f of [220, 331, 1240]) {
      const o = ac.createOscillator();
      o.type = 'triangle';
      o.frequency.setValueAtTime(f * 1.6, t);
      o.frequency.exponentialRampToValueAtTime(f, t + 0.25);
      const og = ac.createGain();
      og.gain.setValueAtTime(0.3, t);
      og.gain.exponentialRampToValueAtTime(0.001, t + dur);
      o.connect(og).connect(g);
      o.start(t);
      o.stop(t + dur);
    }
    g.gain.setValueAtTime(1, t);
  }
}
