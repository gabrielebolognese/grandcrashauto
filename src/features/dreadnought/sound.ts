import * as THREE from 'three';
import type { GameContext } from '../../game/contracts';
import { DN } from './config';

/**
 * T7-N01 · generated sounds on the game's AudioContext: the 40 cm muzzle CRACK + a 0.8 s sub-bass thump (delayed by
 * distance / 343), the shell WHISTLE (a falling shriek that grows as it comes down near the camera), the far RUMBLE of a
 * salvo landing over the horizon, the magazine ROAR. Blasts themselves are F01's (fx.blast booms).
 */
const _v = new THREE.Vector3();
const _r = new THREE.Vector3();

export class DreadSound {
  private ac: AudioContext | null = null;
  private out: GainNode | null = null;
  private noise: AudioBuffer | null = null;
  private voices = 0;

  constructor(private ctx: GameContext) {}

  private ready(): boolean {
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
    const lvl = s.muted ? 0 : s.masterVolume * s.sfxVolume * DN.volume;
    this.out!.gain.value = lvl;
    return lvl > 0.001;
  }

  private place(pos: THREE.Vector3, ref: number): { gain: number; pan: number; dist: number } {
    const cam = this.ctx.engine.camera;
    const d = _v.copy(pos).sub(cam.position);
    const dist = d.length();
    _r.set(1, 0, 0).applyQuaternion(cam.quaternion);
    const pan = dist > 0.5 ? THREE.MathUtils.clamp(d.dot(_r) / dist, -1, 1) * 0.7 : 0;
    return { gain: ref / (ref + dist), pan, dist };
  }

  private voice(gain: number, pan: number, dur: number, delay: number): GainNode | null {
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
    }, (delay + dur + 0.2) * 1000);
    return g;
  }

  private noiseBurst(g: GainNode, t: number, dur: number, f0: number, f1: number, q: number, peak: number): void {
    const ac = this.ac!;
    const src = ac.createBufferSource();
    src.buffer = this.noise;
    const bp = ac.createBiquadFilter();
    bp.type = 'lowpass';
    bp.Q.value = q;
    bp.frequency.setValueAtTime(f0, t);
    bp.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const e = ac.createGain();
    e.gain.setValueAtTime(0.0001, t);
    e.gain.exponentialRampToValueAtTime(peak, t + 0.012);
    e.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(bp);
    bp.connect(e);
    e.connect(g);
    src.start(t, Math.random() * 0.3, dur + 0.05);
  }

  /** One gun (or a turret's ripple): `big` 1 = 40 cm, 0.5 = 20 cm, 0.25 = secondary. */
  gun(pos: THREE.Vector3, big: number): void {
    if (!this.ready()) return;
    const { gain, pan, dist } = this.place(pos, 400 * big);
    if (gain < 0.02) return;
    const delay = Math.min(6, dist / 343);
    const g = this.voice(Math.min(1, gain * 1.6), pan, 1.6, delay);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime + delay + 0.01;
    // crack: bright noise, fast
    this.noiseBurst(g, t, 0.35 + 0.3 * big, 9000, 300, 0.7, 0.9);
    // sub-bass thump 0.8 s
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(70 - 25 * big, t);
    o.frequency.exponentialRampToValueAtTime(24, t + 0.8);
    const e = ac.createGain();
    e.gain.setValueAtTime(0.0001, t);
    e.gain.exponentialRampToValueAtTime(0.9 * big + 0.2, t + 0.02);
    e.gain.exponentialRampToValueAtTime(0.0001, t + 0.85);
    o.connect(e);
    e.connect(g);
    o.start(t);
    o.stop(t + 0.9);
  }

  /** Incoming shriek of a shell that lands at `at` (LOCAL) in `dur` s (only near the camera). */
  whistle(at: THREE.Vector3, dur: number, big = 1): void {
    if (!this.ready()) return;
    const { gain, pan } = this.place(at, 300);
    if (gain < 0.05) return;
    const d = Math.max(0.5, Math.min(6, dur));
    const g = this.voice(gain * 0.5 * big, pan, d, 0);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime + 0.01;
    const o = ac.createOscillator();
    o.type = 'triangle';
    o.frequency.setValueAtTime(1500, t);
    o.frequency.exponentialRampToValueAtTime(380, t + d);
    const e = ac.createGain();
    e.gain.setValueAtTime(0.0001, t);
    e.gain.exponentialRampToValueAtTime(0.5, t + d * 0.85);
    e.gain.exponentialRampToValueAtTime(0.0001, t + d);
    o.connect(e);
    e.connect(g);
    o.start(t);
    o.stop(t + d + 0.02);
    this.noiseBurst(g, t, d, 3000, 900, 2, 0.25);
  }

  /** A salvo landing far away: a rolling low rumble (delayed by distance, capped). */
  rumble(at: THREE.Vector3, n: number): void {
    if (!this.ready()) return;
    const { gain, pan, dist } = this.place(at, 3000);
    if (gain < 0.03) return;
    const delay = Math.min(8, dist / 343);
    const g = this.voice(gain * Math.min(1.2, 0.4 + n * 0.08), pan, 3, delay);
    if (!g) return;
    const t = this.ac!.currentTime + delay;
    for (let i = 0; i < Math.min(5, n); i++) this.noiseBurst(g, t + i * (0.12 + Math.random() * 0.2), 2.2, 420, 40, 0.9, 0.8);
  }

  /** The magazine: a long deep roar. */
  roar(at: THREE.Vector3): void {
    if (!this.ready()) return;
    const { gain, pan, dist } = this.place(at, 6000);
    const delay = Math.min(10, dist / 343);
    const g = this.voice(Math.min(1, gain * 1.5), pan, 6, delay);
    if (!g) return;
    const ac = this.ac!;
    const t = ac.currentTime + delay;
    this.noiseBurst(g, t, 5.5, 2500, 30, 0.8, 1);
    const o = ac.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(48, t);
    o.frequency.exponentialRampToValueAtTime(18, t + 4);
    const e = ac.createGain();
    e.gain.setValueAtTime(0.0001, t);
    e.gain.exponentialRampToValueAtTime(1, t + 0.05);
    e.gain.exponentialRampToValueAtTime(0.0001, t + 4.5);
    o.connect(e);
    e.connect(g);
    o.start(t);
    o.stop(t + 4.6);
  }
}
