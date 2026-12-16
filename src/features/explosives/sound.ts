import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { XCFG } from './config';

const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

/**
 * X04 sounds: a tiny synth on the game's AudioContext (like X01's WeaponSound): detonator / timer beeps, the arming
 * click, the sticky thunk, the leak hiss and the rocket-barrel roar. Positional by distance + pan from the camera.
 * TODO(F11): the audio lane can play `explosives.chargeBeep` itself and set CONFIG.features.explosives.sound = false.
 */
export class ExplosivesSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    if (!XCFG.sound) return false;
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      const len = Math.floor(a.sampleRate * 0.8);
      this.noise = a.createBuffer(1, len, a.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    }
    const s = this.ctx.settings.values;
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * XCFG.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  /** Gain (ref / (ref + d)) and pan of a world position. Returns false when too far / quiet. */
  private place(pos: THREE.Vector3, ref: number, out: { g: number; p: number }): boolean {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(pos).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    out.p = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    out.g = ref / (ref + dist);
    return out.g > 0.02;
  }
  private pl = { g: 0, p: 0 };

  private voice(gain: number, pan: number, dur: number): GainNode | null {
    const ac = this.ac!;
    if (this.voices > 20) return null;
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
    }, (dur + 0.15) * 1000);
    void gain;
    return g;
  }

  /** A short electronic beep (timer / detonator). */
  beep(pos: THREE.Vector3, freq = 1900, vol = 0.5, dur = 0.07): void {
    if (!this.ready() || !this.place(pos, 14, this.pl)) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const g = this.voice(this.pl.g, this.pl.p, dur);
    if (!g) return;
    const o = ac.createOscillator();
    o.type = 'square';
    o.frequency.value = freq;
    const f = ac.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = 4200;
    o.connect(f);
    f.connect(g);
    const a = vol * this.pl.g;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(a, t + 0.004);
    g.gain.setValueAtTime(a, t + dur * 0.7);
    g.gain.linearRampToValueAtTime(0, t + dur);
    o.start(t);
    o.stop(t + dur + 0.02);
  }

  /** Mechanical click (arming, placing). */
  click(pos: THREE.Vector3, vol = 0.5, pitch = 1): void {
    if (!this.ready() || !this.place(pos, 10, this.pl)) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const g = this.voice(this.pl.g, this.pl.p, 0.08);
    if (!g) return;
    const s = ac.createBufferSource();
    s.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.frequency.value = 3200 * pitch;
    f.Q.value = 3;
    s.connect(f);
    f.connect(g);
    const a = vol * this.pl.g;
    g.gain.setValueAtTime(a, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
    s.start(t, Math.random() * 0.5);
    s.stop(t + 0.07);
  }

  /** A sticky bomb thunking onto something (low thud + click). */
  thunk(pos: THREE.Vector3, metal: boolean): void {
    if (!this.ready() || !this.place(pos, 12, this.pl)) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const g = this.voice(this.pl.g, this.pl.p, 0.18);
    if (!g) return;
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(metal ? 240 : 150, t);
    o.frequency.exponentialRampToValueAtTime(metal ? 90 : 60, t + 0.12);
    o.connect(g);
    const a = 0.6 * this.pl.g;
    g.gain.setValueAtTime(a, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    o.start(t);
    o.stop(t + 0.17);
    this.click(pos, 0.35, metal ? 1.4 : 0.8);
  }

  /** Throw whoosh (soft noise sweep). */
  whoosh(pos: THREE.Vector3): void {
    if (!this.ready() || !this.place(pos, 8, this.pl)) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const g = this.voice(this.pl.g, this.pl.p, 0.3);
    if (!g) return;
    const s = ac.createBufferSource();
    s.buffer = this.noise;
    const f = ac.createBiquadFilter();
    f.type = 'bandpass';
    f.Q.value = 1.2;
    f.frequency.setValueAtTime(500, t);
    f.frequency.exponentialRampToValueAtTime(2200, t + 0.22);
    s.connect(f);
    f.connect(g);
    const a = 0.35 * this.pl.g;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(a, t + 0.06);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.28);
    s.start(t, Math.random() * 0.4);
    s.stop(t + 0.3);
  }

  /** Gas hiss / rocket roar for `dur` s (a leaking or flying barrel). */
  roar(pos: THREE.Vector3, dur: number, rocket: boolean): void {
    if (!this.ready() || !this.place(pos, rocket ? 40 : 16, this.pl)) return;
    const ac = this.ac!;
    const t = ac.currentTime;
    const g = this.voice(this.pl.g, this.pl.p, dur + 0.2);
    if (!g) return;
    const s = ac.createBufferSource();
    s.buffer = this.noise;
    s.loop = true;
    const f = ac.createBiquadFilter();
    f.type = rocket ? 'lowpass' : 'highpass';
    f.frequency.value = rocket ? 900 : 2600;
    s.connect(f);
    f.connect(g);
    const a = (rocket ? 0.75 : 0.32) * this.pl.g;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(a, t + 0.08);
    g.gain.setValueAtTime(a, t + dur * 0.8);
    g.gain.linearRampToValueAtTime(0, t + dur);
    s.start(t, Math.random() * 0.4);
    s.stop(t + dur + 0.05);
  }
}
