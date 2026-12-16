import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { WCFG } from '../weapons/config';
import { GCFG } from './config';

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

/**
 * X03 gun sounds on the game's AudioContext (procedural, positional by distance + pan): the ricochet whine (the
 * spectacular touch), the minigun's electric motor (pitch = spin), brass tinkling on the ground, the hood guns' clack
 * and a wall breaking under sustained fire. Shots and impact ticks stay X01's (WeaponSound). F11 may take over from
 * the `weaponHit {kind:'ricochet'}` event and set CONFIG.features.guns.sound = false.
 * While F11's weapon layer plays (it switches X01's synth off: CONFIG.features.weapons.sound = false) the whine, the
 * brass and the firing motor are F11's: we keep only what it has no event for (ALT spin-up before the first round,
 * the hood clack, the breach).
 */
export class GunSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;
  private lastWhine = 0;
  private lastTink = 0;
  private motor: { osc: OscillatorNode; osc2: OscillatorNode; src: AudioBufferSourceNode; f: BiquadFilterNode; g: GainNode } | null = null;
  private motorLvl = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!GCFG.sound) return false;
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 0.5);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
      this.motor = null;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * GCFG.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Last place(): stereo pan and the sound's travel delay (s). */
  private pan = 0;
  private delay = 0;

  /** Gain by distance (ref m); sets pan + delay (no allocation). */
  private place(pos: THREE.Vector3, ref: number): number {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(pos).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    this.pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    this.delay = Math.min(0.6, dist / 343);
    return ref / (ref + dist);
  }

  private voice(gain: number, pan: number, t: number, dur: number): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 16) return null;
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
    }, (dur + 0.15 + (t - ac.currentTime)) * 1000);
    return g;
  }

  private tone(dest: AudioNode, t: number, dur: number, f0: number, f1: number, peak: number, type: OscillatorType = 'sine', attack = 0.004): void {
    const ac = this.ac!;
    const o = ac.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(f0, t);
    o.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g);
    g.connect(dest);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  private hiss(dest: AudioNode, t: number, dur: number, type: BiquadFilterType, f0: number, f1: number, q: number, peak: number): void {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f);
    f.connect(g);
    g.connect(dest);
    src.start(t, Math.random() * 0.3, dur + 0.05);
  }

  /** F11's weapon layer is playing the guns (X01's synth switched off). */
  get f11(): boolean {
    return WCFG.sound === false;
  }

  /** The ricochet: a bright click and a falling whine (pyeeooww), ≤ 8 a second. */
  whine(pos: THREE.Vector3): void {
    if (this.f11 || !this.ready()) return;
    const ac = this.ac!;
    if (ac.currentTime - this.lastWhine < 0.12) return;
    this.lastWhine = ac.currentTime;
    const gain = this.place(pos, 30);
    if (gain < 0.04) return;
    const t = ac.currentTime + 0.002 + this.delay;
    const g = this.voice(gain, this.pan, t, 0.5);
    if (!g) return;
    const f0 = 2300 + Math.random() * 1400;
    this.hiss(g, t, 0.025, 'highpass', 5000, 3500, 0.7, 0.5);
    this.tone(g, t + 0.005, 0.28 + Math.random() * 0.12, f0, f0 * (0.32 + Math.random() * 0.1), 0.32, 'sine', 0.01);
    this.tone(g, t + 0.005, 0.22, f0 * 1.51, f0 * 0.5, 0.08, 'triangle', 0.01);
  }

  /** Brass hitting the floor: a tiny high tink (only near the camera, ≤ 14 a second). */
  tink(pos: THREE.Vector3): void {
    if (this.f11 || !this.ready()) return;
    const ac = this.ac!;
    if (ac.currentTime - this.lastTink < 0.07) return;
    const gain = this.place(pos, 4);
    if (gain < 0.12) return;
    this.lastTink = ac.currentTime;
    const t = ac.currentTime + 0.002;
    const g = this.voice(gain * 0.5, this.pan, t, 0.12);
    if (!g) return;
    const f = 4200 + Math.random() * 2600;
    this.tone(g, t, 0.05, f, f * 0.96, 0.22, 'sine', 0.001);
    this.tone(g, t + 0.004, 0.04, f * 1.37, f * 1.3, 0.1, 'sine', 0.001);
  }

  /** The hood guns lock up: a heavy clack. */
  clack(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const gain = this.place(pos, 8);
    const t = ac.currentTime + 0.002;
    const g = this.voice(gain, this.pan, t, 0.25);
    if (!g) return;
    this.tone(g, t, 0.09, 220, 90, 0.5, 'triangle');
    this.hiss(g, t, 0.05, 'bandpass', 2600, 1800, 2.5, 0.45);
    this.hiss(g, t + 0.07, 0.04, 'bandpass', 3400, 2600, 3, 0.35);
  }

  /** A wall section giving way under sustained fire. */
  crunch(pos: THREE.Vector3): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    const gain = this.place(pos, 40);
    const t = ac.currentTime + 0.002 + this.delay;
    const g = this.voice(gain, this.pan, t, 0.9);
    if (!g) return;
    this.tone(g, t, 0.35, 90, 38, 0.9);
    this.hiss(g, t, 0.6, 'lowpass', 1800, 260, 0.8, 0.8);
    this.hiss(g, t + 0.05, 0.45, 'bandpass', 900, 400, 1.2, 0.5);
  }

  /** Minigun motor: a whirring electric drive, pitch and level = spin (0 = off). Call every frame. */
  motorLevel(level: number, firing: boolean, pos: THREE.Vector3 | null): void {
    if (level < 0.005 && this.motorLvl < 0.005) return;
    if (!this.ready()) return;
    const ac = this.ac!;
    if (!this.motor) {
      const osc = ac.createOscillator();
      osc.type = 'sawtooth';
      const osc2 = ac.createOscillator();
      osc2.type = 'square';
      const src = ac.createBufferSource();
      src.buffer = this.noise;
      src.loop = true;
      const f = ac.createBiquadFilter();
      f.type = 'bandpass';
      f.Q.value = 1.6;
      const g = ac.createGain();
      g.gain.value = 0;
      const og = ac.createGain();
      og.gain.value = 0.35;
      osc.connect(f);
      osc2.connect(og);
      og.connect(f);
      src.connect(f);
      f.connect(g);
      g.connect(this.out!);
      osc.start();
      osc2.start();
      src.start();
      this.motor = { osc, osc2, src, f, g };
    }
    this.motorLvl = level;
    const m = this.motor;
    const t = ac.currentTime;
    const near = pos ? this.place(pos, 10) : 1;
    m.osc.frequency.setTargetAtTime(55 + level * 190, t, 0.05);
    m.osc2.frequency.setTargetAtTime(110 + level * 380, t, 0.05);
    m.f.frequency.setTargetAtTime(500 + level * 1700 + (firing ? 400 : 0), t, 0.05);
    m.g.gain.setTargetAtTime(level * (firing ? 0.16 : 0.24) * near, t, 0.04);
  }

  dispose(): void {
    try {
      this.motor?.osc.stop();
      this.motor?.osc2.stop();
      this.motor?.src.stop();
      this.out?.disconnect();
    } catch {
      /* ignore */
    }
    this.motor = null;
  }
}
