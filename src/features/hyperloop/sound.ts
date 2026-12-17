import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';

const _d = new THREE.Vector3();
const _r = new THREE.Vector3();

/**
 * Y09 · Hyperloop sounds on the game's AudioContext (no assets): a pod rushing past (band-passed noise swell, panned),
 * glass bursts (bright noise crackle + tinkle), the depressurising whoomp, impact thuds and the cabin's speed hum while
 * riding (looped noise, gain / cutoff follow the speed). F11 may take over through the events.
 */
export class LoopSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private hum: AudioBufferSourceNode | null = null;
  private humLp: BiquadFilterNode | null = null;
  private humGain: GainNode | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
    const a = (this.ctx.audio as unknown as { ac?: AudioContext | null }).ac ?? null;
    if (!a || a.state !== 'running') return false;
    if (a !== this.ac) {
      this.stopHum();
      this.ac = a;
      this.out = a.createGain();
      this.out.connect(a.destination);
      this.noise = null;
    }
    const s = this.ctx.settings.values;
    this.out!.gain.value = s.muted ? 0 : s.masterVolume * s.sfxVolume;
    return true;
  }

  private buf(): AudioBuffer {
    const ac = this.ac!;
    if (!this.noise) {
      const n = ac.sampleRate * 2;
      this.noise = ac.createBuffer(1, n, ac.sampleRate);
      const d = this.noise.getChannelData(0);
      for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    }
    return this.noise;
  }

  /** Gain (0..1), pan and delay for a LOCAL position. */
  private place(pos: THREE.Vector3, ref: number): { g: number; pan: number; delay: number } | null {
    const cam = this.ctx.engine.camera;
    const d = _d.copy(pos).sub(cam.position);
    const dist = d.length();
    const g = Math.min(1, ref / (ref + dist));
    if (g < 0.015) return null;
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    return { g, pan: dist > 1 ? Math.max(-1, Math.min(1, d.dot(_r) / dist)) * 0.7 : 0, delay: Math.min(4, dist / 343) };
  }

  private burst(pos: THREE.Vector3, ref: number, gain: number, f0: number, f1: number, q: number, dur: number, type: BiquadFilterType = 'bandpass'): void {
    if (this.voices > 10 || !this.ready()) return;
    const pl = this.place(pos, ref);
    if (!pl) return;
    const ac = this.ac!;
    const t0 = ac.currentTime + pl.delay;
    const src = ac.createBufferSource();
    src.buffer = this.buf();
    src.playbackRate.value = 0.8 + Math.random() * 0.4;
    const f = ac.createBiquadFilter();
    f.type = type;
    f.Q.value = q;
    f.frequency.setValueAtTime(f0, t0);
    f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t0 + dur);
    const g = ac.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gain * pl.g), t0 + Math.min(0.05, dur * 0.2));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    const p = ac.createStereoPanner();
    p.pan.value = pl.pan;
    src.connect(f).connect(g).connect(p).connect(this.out!);
    src.start(t0, Math.random() * 1.5, dur + 0.1);
    this.voices++;
    src.onended = () => {
      this.voices--;
      src.disconnect();
    };
  }

  /** A pod rushing past within earshot (pos LOCAL). */
  whoosh(pos: THREE.Vector3, k: number): void {
    this.burst(pos, 60, 0.9 * k, 300, 2400, 0.8, 1.1);
  }

  /** A section bursting (big = the hit one). */
  glass(pos: THREE.Vector3, big: boolean): void {
    this.burst(pos, big ? 260 : 120, big ? 1 : 0.45, 6000, 2500, 0.6, big ? 1.4 : 0.6, 'highpass');
    if (big) this.burst(pos, 300, 1, 180, 40, 0.7, 1.8, 'lowpass');
  }

  /** Thud / crunch (ground contacts, pod slams). */
  thud(pos: THREE.Vector3, k: number): void {
    this.burst(pos, 220, Math.min(1, 0.4 + k), 220, 35, 0.9, 1.2, 'lowpass');
    this.burst(pos, 120, Math.min(1, 0.3 + k * 0.5), 1600, 400, 0.6, 0.5);
  }

  /** Cabin hum while riding (speed m/s, 0 = off). */
  cabin(speed: number): void {
    if (!this.ready()) return;
    const ac = this.ac!;
    if (speed <= 0.5) {
      if (this.humGain) this.humGain.gain.setTargetAtTime(0, ac.currentTime, 0.3);
      return;
    }
    if (!this.hum) {
      const src = ac.createBufferSource();
      src.buffer = this.buf();
      src.loop = true;
      const lp = ac.createBiquadFilter();
      lp.type = 'lowpass';
      lp.Q.value = 0.7;
      const g = ac.createGain();
      g.gain.value = 0;
      src.connect(lp).connect(g).connect(this.out!);
      src.start();
      this.hum = src;
      this.humLp = lp;
      this.humGain = g;
    }
    const k = Math.min(1, speed / 280);
    this.humLp!.frequency.setTargetAtTime(120 + 900 * k, ac.currentTime, 0.2);
    this.humGain!.gain.setTargetAtTime(0.08 + 0.22 * k, ac.currentTime, 0.2);
  }

  private stopHum(): void {
    try {
      this.hum?.stop();
    } catch {
      /* already stopped */
    }
    this.hum?.disconnect();
    this.hum = null;
    this.humLp = null;
    this.humGain = null;
  }

  dispose(): void {
    this.stopHum();
    this.out?.disconnect();
    this.out = null;
    this.ac = null;
  }
}
